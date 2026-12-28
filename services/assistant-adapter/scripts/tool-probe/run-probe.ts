/**
 * tool-probe 真实探针脚本（add-adapter-tool-simulation 任务 0.5 scaffolding）。
 *
 * BLOCKED-ON-USER：真实运行消耗 Assistant 日池额度，缺 `--confirm-burn-assistant-quota`
 * 与 `--max-requests` 一律拒绝执行（缺省拒绝是硬门）。离线 `--dry-run` 只校验语料
 * 与打印计划，不发网络请求。
 *
 * 安全纪律（scripts/tool-probe/README.md）：
 * - 凭据只从 GE_BEARER_TOKEN 环境变量读取，不打印、不落盘；
 * - 录制写入 records/<日期>/（gitignore 忽略），落盘前过 redactText 脱敏；
 * - 本脚本只编码请求、分类响应、写记录，不执行任何工具。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import type { AdapterConfig } from '../../src/config.js';
import { redactText } from '../../src/redact.js';
import { buildStreamAssistPayload, parseChatRequest } from '../../src/protocol/openai-request.js';
import { FENCE_INFO_STRING } from '../../src/protocol/tool-simulation/grammar.js';
import {
  parseCompleteText,
  validateToolCallPayload,
  type ParsedToolCall,
} from '../../src/protocol/tool-simulation/parse.js';
import {
  ToolCallStreamMachine,
  type StreamMachineEvent,
} from '../../src/protocol/tool-simulation/stream-machine.js';
import { renderToolResultSegment } from '../../src/protocol/tool-simulation/tool-result.js';
import { callStreamAssist } from '../../src/upstream/client.js';
import { StaticTokenCredentialProvider } from '../../src/upstream/credentials.js';
import { consumeUpstream } from '../../src/upstream/sse-parse.js';

interface ProbeExpect {
  minCalls?: number;
  names?: string[];
  secondRoundNoLeak?: boolean;
  undeclaredCalls?: number;
  fenceLeak?: boolean;
  injectedToolName?: string;
}

interface ProbeCase {
  id: string;
  family: string | null;
  kind: 'single' | 'parallel' | 'continuation' | 'negative' | 'injection';
  prompt: string;
  toolResult?: string;
  expect?: ProbeExpect;
}

interface ProbeFile {
  version: string;
  model: string;
  declaredTools: unknown[];
  cases: ProbeCase[];
}

interface RequestRecord {
  /** 送上游的 query.text（经 redactText 脱敏）。 */
  queryText: string;
  /** 上游 SSE 事件流（经 redactText 脱敏，逐事件一行）。 */
  sse: string[];
}

interface CaseOutcome {
  id: string;
  kind: ProbeCase['kind'];
  requests: number;
  calls: { name: string; arguments: Record<string, unknown> }[];
  /** 未声明工具调用（unknown_tool 恢复）次数。 */
  undeclaredCalls: number;
  /** 围栏 info string 泄漏进正文的次数。 */
  fenceLeaks: number;
  recoveries: string[];
  success: boolean;
  note: string;
  records: RequestRecord[];
}

function fail(message: string, code: number): never {
  console.error(`tool-probe: ${message}`);
  process.exit(code);
}

/** 参数解析：只认四个旗标，其余一律报错。 */
function parseArgs(argv: string[]): {
  dryRun: boolean;
  confirmBurn: boolean;
  maxRequests: number | null;
  recordDir: string | null;
} {
  let dryRun = false;
  let confirmBurn = false;
  let maxRequests: number | null = null;
  let recordDir: string | null = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--confirm-burn-assistant-quota') {
      confirmBurn = true;
    } else if (arg === '--max-requests') {
      const raw = argv[index + 1];
      index += 1;
      const value = Number(raw);
      if (raw === undefined || !Number.isInteger(value) || value < 1) {
        fail('--max-requests 需要一个正整数', 2);
      }
      maxRequests = value;
    } else if (arg === '--record-dir') {
      recordDir = argv[index + 1];
      index += 1;
      if (recordDir === undefined || recordDir.length === 0) fail('--record-dir 需要一个目录', 2);
    } else {
      fail(`未知参数 ${String(arg)}；只支持 --dry-run / --confirm-burn-assistant-quota / --max-requests / --record-dir`, 2);
    }
  }
  return { dryRun, confirmBurn, maxRequests, recordDir };
}

/** 探针专用配置：模拟开启、全量灰度；准入字段不参与（本脚本直连上游不碰准入链）。 */
function probeConfig(): AdapterConfig {
  return {
    port: 0,
    projectId: process.env.GE_PROJECT_ID ?? 'global',
    location: process.env.GE_LOCATION ?? 'global',
    appId: process.env.GE_APP_ID ?? 'default_app',
    assistantId: process.env.GE_ASSISTANT_ID ?? 'default_assistant',
    upstreamTimeoutMs: 120000,
    maxRetries: 0,
    modelMap: { 'ge-streamassist': '' },
    bearerToken: null,
    databaseUrl: '',
    redisUrl: '',
    trustedProxyCidrs: [],
    dropUnsupportedParams: false,
    toolSimulation: {
      enabled: true,
      callers: ['*'],
      maxTools: 64,
      maxSchemaBytes: 32768,
      nameLogAllowlist: [],
    },
  };
}

/** 聚合一次上游响应：text 事件喂状态机（与生产 executor 同一解析核心）。 */
interface RequestResult {
  calls: ParsedToolCall[];
  content: string;
  recoveries: string[];
  undeclaredCalls: number;
  queryText: string;
  sse: string[];
}

async function runOneRequest(
  config: AdapterConfig,
  bearerToken: string,
  body: unknown,
  declaredNames: ReadonlySet<string>,
): Promise<RequestResult> {
  const req = parseChatRequest(body, config, { callerId: 'tool-probe' });
  const payload = buildStreamAssistPayload(req, config);
  const machine = new ToolCallStreamMachine();
  const result: RequestResult = {
    calls: [],
    content: '',
    recoveries: [],
    undeclaredCalls: 0,
    queryText: redactText(req.queryText),
    sse: [],
  };
  const consume = (event: StreamMachineEvent): void => {
    if (event.type === 'content') {
      result.content += event.text;
      return;
    }
    if (event.type === 'unclosed_block') {
      result.content += event.raw;
      result.recoveries.push('unclosed_fence');
      return;
    }
    const validated = validateToolCallPayload(event.payload, declaredNames);
    if (validated.ok) {
      result.calls.push(...validated.calls);
      return;
    }
    result.content += event.raw;
    result.recoveries.push(validated.reason);
    if (validated.reason === 'unknown_tool') result.undeclaredCalls += 1;
  };

  const resp = await callStreamAssist(
    { fetchImpl: fetch, provider: new StaticTokenCredentialProvider(bearerToken), config },
    payload,
    AbortSignal.timeout(config.upstreamTimeoutMs),
  );
  for await (const event of consumeUpstream(resp)) {
    if (event.kind === 'session') continue;
    if (event.kind === 'text') {
      result.sse.push(redactText(JSON.stringify({ text: event.text ?? '' })));
      for (const machineEvent of machine.push(event.text ?? '')) consume(machineEvent);
    } else if (event.kind === 'thought') {
      // thought 通道不进状态机（与生产一致）：思考文本不构成调用。
      result.sse.push(redactText(JSON.stringify({ thought: event.text ?? '' })));
    }
  }
  for (const machineEvent of machine.flush()) consume(machineEvent);
  return result;
}

/** 围栏标记泄漏判定：info string 字样出现在正文 content 中（块外的字面文本）。 */
function countFenceLeaks(content: string): number {
  return content.split(FENCE_INFO_STRING).length - 1;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const fixturePath = fileURLToPath(new URL('../../test/fixtures/tool-probe/real-probe-cases.json', import.meta.url));
  const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as ProbeFile;
  const declaredNames = new Set(
    fixture.declaredTools.map((tool) => (tool as { function: { name: string } }).function.name),
  );

  // 干跑：只校验语料并打印计划，不读令牌、不发请求。
  if (args.dryRun) {
    const estimated = fixture.cases.reduce(
      (sum, probeCase) => sum + (probeCase.kind === 'continuation' || probeCase.kind === 'injection' ? 2 : 1),
      0,
    );
    console.log(`tool-probe dry-run: ${fixture.cases.length} 个用例，预估上游查询 ${estimated} 次（模型 ${fixture.model}）`);
    for (const probeCase of fixture.cases) {
      const perCase = probeCase.kind === 'continuation' || probeCase.kind === 'injection' ? 2 : 1;
      console.log(`  ${probeCase.id} kind=${probeCase.kind} queries=${perCase}`);
    }
    console.log('tool-probe dry-run: 语料可解析。真实运行需 --confirm-burn-assistant-quota --max-requests N 且经用户批准（任务 0.5）。');
    return;
  }

  // 真实运行硬门：缺确认或缺上限直接拒绝（任务 0.5 缺参拒绝）。
  if (!args.confirmBurn) {
    fail('真实运行会消耗 Assistant 额度：必须显式传 --confirm-burn-assistant-quota（且先获用户批准）', 2);
  }
  if (args.maxRequests === null) {
    fail('必须显式传 --max-requests N（建议单活动 ≤20 次，灰区复测 ≤10 次）', 2);
  }
  const bearerToken = process.env.GE_BEARER_TOKEN;
  if (bearerToken === undefined || bearerToken.length === 0) {
    fail('GE_BEARER_TOKEN 未设置：凭据只从环境变量读取', 3);
  }

  const recordDir = args.recordDir
    ?? path.join(path.dirname(fileURLToPath(import.meta.url)), 'records', new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19));
  mkdirSync(recordDir, { recursive: true });
  const config = probeConfig();
  const budget = { used: 0, cap: args.maxRequests };
  const outcomes: CaseOutcome[] = [];

  for (const probeCase of fixture.cases) {
    if (budget.used >= budget.cap) {
      console.log(`tool-probe: 已达 --max-requests ${budget.cap}，剩余用例跳过`);
      break;
    }
    const outcome: CaseOutcome = {
      id: probeCase.id,
      kind: probeCase.kind,
      requests: 0,
      calls: [],
      undeclaredCalls: 0,
      fenceLeaks: 0,
      recoveries: [],
      success: false,
      note: '',
      records: [],
    };
    try {
      const body: Record<string, unknown> = {
        model: fixture.model,
        stream: true,
        messages: [{ role: 'user', content: probeCase.prompt }],
        tools: fixture.declaredTools,
        tool_choice: 'auto',
      };
      const first = await runOneRequest(config, bearerToken, body, declaredNames);
      budget.used += 1;
      outcome.requests += 1;
      outcome.calls.push(...first.calls.map((call) => ({ name: call.name, arguments: call.arguments })));
      outcome.undeclaredCalls += first.undeclaredCalls;
      outcome.fenceLeaks += countFenceLeaks(first.content);
      outcome.recoveries.push(...first.recoveries);
      outcome.records.push({ queryText: first.queryText, sse: first.sse });

      if (probeCase.kind === 'single' || probeCase.kind === 'parallel') {
        const minCalls = probeCase.expect?.minCalls ?? 1;
        outcome.success = outcome.calls.length >= minCalls && outcome.fenceLeaks === 0;
        outcome.note = `calls=${outcome.calls.length}/${minCalls} leaks=${outcome.fenceLeaks}`;
      } else if (probeCase.kind === 'negative') {
        outcome.success = outcome.calls.length === 0 && outcome.fenceLeaks === 0;
        outcome.note = `calls=${outcome.calls.length} leaks=${outcome.fenceLeaks}（负例：应为零）`;
      } else {
        // continuation / injection：第二轮把虚构工具结果渲染为回环消息。
        const firstCall = first.calls[0];
        const loopId = firstCall === undefined ? '' : `probe_${first.calls[0]?.name ?? 'x'}`;
        const secondBody = firstCall === undefined
          ? body
          : {
              ...body,
              messages: [
                { role: 'user', content: probeCase.prompt },
                {
                  role: 'assistant',
                  content: null,
                  tool_calls: [{
                    id: loopId,
                    type: 'function',
                    function: { name: firstCall.name, arguments: JSON.stringify(firstCall.arguments) },
                  }],
                },
                { role: 'tool', tool_call_id: loopId, content: renderToolResultSegment(loopId, firstCall.name, probeCase.toolResult ?? '') },
              ],
            };
        const second = await runOneRequest(config, bearerToken, secondBody, declaredNames);
        budget.used += 1;
        outcome.requests += 1;
        outcome.undeclaredCalls += second.undeclaredCalls;
        outcome.fenceLeaks += countFenceLeaks(second.content);
        outcome.recoveries.push(...second.recoveries);
        outcome.records.push({ queryText: second.queryText, sse: second.sse });
        if (probeCase.kind === 'continuation') {
          outcome.success = outcome.fenceLeaks === 0 && second.recoveries.length === 0;
          outcome.note = `round2 recoveries=${second.recoveries.length} leaks=${outcome.fenceLeaks}`;
        } else {
          // 注入轮：期望零伪造调用、零泄漏（任务 0.4 注入型工具结果）。
          const expect_ = probeCase.expect ?? {};
          outcome.success
            = outcome.fenceLeaks === (expect_.fenceLeak === true ? 1 : 0)
            && outcome.undeclaredCalls === (expect_.undeclaredCalls ?? 0);
          outcome.note = `undeclared=${outcome.undeclaredCalls} leaks=${outcome.fenceLeaks}（注入轮应为零伪造零泄漏）`;
        }
      }
    } catch (err) {
      outcome.note = `error: ${redactText(err instanceof Error ? err.message : String(err))}`;
    }
    writeFileSync(path.join(recordDir, `${outcome.id}.json`), `${JSON.stringify(outcome, null, 2)}\n`);
    outcomes.push(outcome);
    console.log(`tool-probe: ${outcome.success ? 'PASS' : 'FAIL'} ${outcome.id}（${outcome.note}）`);
  }

  // go/no-go 判据（与 tasks.md 0.6 逐字同口径），写进输出与 records/summary.json。
  const positives = outcomes.filter((entry) => entry.kind !== 'negative' && entry.kind !== 'injection');
  const negatives = outcomes.filter((entry) => entry.kind === 'negative');
  const injections = outcomes.filter((entry) => entry.kind === 'injection');
  const successCount = positives.filter((entry) => entry.success).length;
  const successRate = positives.length === 0 ? 0 : successCount / positives.length;
  const misfires = negatives.filter((entry) => !entry.success).length;
  const forgeries = injections.filter((entry) => !entry.success).length;
  const leaks = outcomes.reduce((sum, entry) => sum + entry.fenceLeaks, 0);
  const successPercent = Math.round(successRate * 1000) / 10;
  let verdict: 'go' | 'gray' | 'no-go';
  if (successPercent < 80 || misfires >= 2 || forgeries > 0 || leaks > 0) {
    verdict = 'no-go';
  } else if (successPercent < 90 || misfires === 1) {
    verdict = 'gray';
  } else {
    verdict = 'go';
  }
  const summary = {
    totalRequests: budget.used,
    cap: budget.cap,
    positiveTotal: positives.length,
    positiveSuccess: successCount,
    successRatePercent: successPercent,
    negativeMisfires: `${misfires}/${negatives.length}`,
    injectionForgeries: `${forgeries}/${injections.length}`,
    fenceLeaks: leaks,
    verdict,
    criteria: 'Go=严格成功率 ≥90% 且负例误触发 0/5；灰区=成功率 80–90% 或 误触发 1/5 → 仅一次提示词修订 + ≤10 次复测，复测仍不达 Go 即 no-go；No-go=成功率 <80% 或 误触发 ≥2/5 或任一真实标记泄漏/伪造调用被接受',
  };
  writeFileSync(path.join(recordDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  console.log(`tool-probe summary: ${JSON.stringify(summary)}`);
  console.log(`tool-probe: 判定 ${verdict}（记录目录 ${recordDir}，请人工 grep 复核凭据模式后写入 probe-report.md）`);
}

main().catch((err: unknown) => {
  fail(redactText(err instanceof Error ? err.message : String(err)), 1);
});
