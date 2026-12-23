// mock fixtures：导入即注册（design D3，页面自持 fixtures 与注册）；
// CHANNELS 常量同时是通道卡与 PAYG 框的静态文案来源（live 模式沿用，
// 见下方「静态区块」说明）
import "./data.js";
import { CHANNELS } from "./data.js";
import type { ReactNode } from 'react';
import {
  AdapterSessionPill,
  AdapterTokenPrompt,
  MissingDataSource,
  NotReadyPlaceholder,
  getApiMode,
  useAdapterSession,
  useLiveChannels,
  usePageData,
  type AdapterHealthOutcome,
  type AdapterModel,
  type AdapterModelsOutcome,
  type ChannelsData,
} from '../../api/index.js';
import { PaginatedTable, type Column } from '../../pagination/index.js';

type ModelRow = ChannelsData['modelCatalog'][number];
const modelColumns: Column<ModelRow>[] = [
  { key: 'name', header: '模型名', cellClass: 'mono' },
  { key: 'channel', header: '通道' },
  { key: 'upstreamModel', header: '上游实际模型', cellClass: 'mono' },
  { key: 'billing', header: '计费' },
  { key: 'note', header: '说明' },
];

/**
 * 通道与模型页：系统拓扑、两条通道状态卡、模型清单（New API 渠道视图）。
 *
 * mock 与 live 的分野（task 4.3）：
 * - 静态区块两种模式一致——拓扑图是设计文档内容（本来就硬编码在页面里），
 *   通道卡的描述性行（prefix/upstream/impl/identity/metering/capacity）与
 *   PAYG 兜底说明同属静态文案，live 下沿用不伪造；
 * - live 新增三块：assistant-adapter 健康状态（匿名探测 /health/ready）、
 *   模型清单 live 行（/v1/models，需独立 caller key）、版本信息恒占位
 *   （adapter 未暴露版本字段）；
 * - live 下无来源的运行时值不显示：PAYG 开关状态、模型表的通道/上游/计费/
 *   说明列一律「—」或占位，不从 fixtures 抄值。
 */
export function ChannelsPage() {
  const mode = getApiMode();
  if (mode === 'live') return <ChannelsLiveView />;
  return <ChannelsMockView />;
}

/** mock 模式视图：fixtures 驱动，行为与接线 live 前完全一致。 */
function ChannelsMockView() {
  const result = usePageData<ChannelsData>('channels');
  if (result.status === 'not_ready') {
    return <NotReadyPlaceholder page="通道与模型" reason={result.reason} />;
  }
  if (result.status === 'loading') {
    return <div className="note">加载中…</div>;
  }
  const d = result.data;
  return (
    <>
      <TopologySection />
      <ChannelCardsSection channels={d.channels} />
      <h2>模型清单（New API 渠道视图）</h2>
      <div className="card">
        <PaginatedTable columns={modelColumns} rows={d.modelCatalog} getRowKey={(r) => r.name} ariaLabel="模型清单分页" />
        <div className="note">
          白名单只有 Gemini 系：Claude 系经 agy 恒按量计费不扣坐席额度，永不进白名单（§7.1 硬约束）。
        </div>
      </div>
      <PaygSection
        statusSlot={<span className="badge b-frozen">{d.paygEnabled ? '已开启' : '已关闭'}</span>}
      />
    </>
  );
}

/** live 模式视图：静态区块照旧，健康/模型/版本按探测结果呈现，无来源值显示占位。 */
function ChannelsLiveView() {
  const result = useLiveChannels();
  const session = useAdapterSession();
  const health = result.status === 'ready' ? result.data.health : undefined;
  const models = result.status === 'ready' ? result.data.models : undefined;
  return (
    <>
      <TopologySection />
      <ChannelCardsSection
        channels={CHANNELS.channels}
        c1Extra={<AdapterHealthSlot outcome={health} />}
      />
      <LiveModelsSection outcome={models} rejection={session.rejection} />
      <MissingDataSource
        title="版本信息"
        reason="assistant-adapter 的健康与模型端点都没有版本字段，无数据来源"
        source="assistant-adapter"
      />
      <PaygSection
        statusSlot={
          <>
            <span className="badge b-frozen">—</span>
            <span className="note">（live 模式没有 PAYG 状态数据源，不显示模拟值）</span>
          </>
        }
      />
    </>
  );
}

// ---------- 静态区块（两种模式共用，内容为设计文档文案） ----------

/** 系统拓扑：生产设计篇 §3/§4 的静态示意，两种模式一致。 */
function TopologySection() {
  return (
    <>
      <h2>
        系统拓扑 <span className="ref">生产设计篇 §3 系统上下文 · §4 逻辑视图</span>
      </h2>
      <div className="card flow">
        <div className="frow">
          <div className="fnode" style={{ flex: 2 }}>
            <b>员工的 Agent</b>
            <span className="d">Claude Code · 自研 Agent 等，软件不换</span>
          </div>
          <div className="farrow">
            <span className="lbl">OpenAI / Anthropic 协议</span>唯一入口
          </div>
          <div className="fnode gateway" style={{ flex: 1.4 }}>
            <b>New API</b>
            <span className="d">公司现成实例 · 令牌 · 分组 · 按人计量<br />本项目只注册渠道，不部署</span>
          </div>
          <div className="farrow">
            <span className="lbl">按模型名分流</span>
          </div>
        </div>
        <div className="frow">
          <div className="chan c1">
            <span className="tag">通道一 · ge-assistant-*</span>
            <div className="steps">
              <span className="s">assistant-adapter</span><span className="a">→</span>
              <span className="s">Discovery Engine streamAssist</span><span className="a">→</span>
              <span className="s">Assistant 日池</span>
            </div>
            <div className="note">官方接口。身份用持证用户身份池。计量按次：200 次/席/日。</div>
          </div>
          <div className="chan c2">
            <span className="tag">通道二 · agy-gemini-*</span>
            <div className="steps">
              <span className="s">seat-router</span><span className="a">→</span>
              <span className="s">seat-agent</span><span className="a">→</span>
              <span className="s">agy-shell</span><span className="a">→</span>
              <span className="s">官方 agy 进程</span><span className="a">→</span>
              <span className="s">开发工具周池</span>
            </div>
            <div className="note">出网由官方二进制完成。身份按额度轮换，Pod 与槽位常驻。计量：token × 系数折美元。</div>
          </div>
        </div>
        <div className="frow">
          <div className="fnode external">
            <b>出海线路</b>
            <span className="d">全部出网经固定出口 IP，长连接流式</span>
          </div>
          <div className="farrow"><span className="lbl">策略下发（虚线）</span></div>
          <div className="fnode external">
            <b>Google 管理后台</b>
            <span className="d">四个开关由 SRE 部署时设置</span>
          </div>
          <div className="farrow" />
          <div className="fnode external">
            <b>台账 PostgreSQL + 会话缓存</b>
            <span className="d">seat-router 两个副本的调度状态全部外置于此</span>
          </div>
        </div>
      </div>
    </>
  );
}

/** 两条通道卡：prefix/upstream/impl/identity/metering/capacity 是静态描述性行。
 * c1Extra 只在 live 用：c1（assistant-adapter 通道）卡内的健康状态区块。 */
function ChannelCardsSection({
  channels,
  c1Extra,
}: {
  channels: ChannelsData['channels'];
  c1Extra?: ReactNode;
}) {
  const c1 = channels.find((x) => x.key === 'c1');
  const c2 = channels.find((x) => x.key === 'c2');
  return (
    <>
      <h2>
        两条通道 <span className="ref">决策 D11：双额度池分通道，不混成一个池</span>
      </h2>
      <div className="grid g2even">
        {c1 && (
          <div className="chan c1">
            <span className="tag">{c1.tag}</span>
            <dl className="kv">
              <dt>模型名前缀</dt><dd className="mono">{c1.prefix}</dd>
              <dt>上游</dt><dd>{c1.upstream}</dd>
              <dt>实现</dt><dd>{c1.impl}</dd>
              <dt>身份</dt><dd>{c1.identity}</dd>
              <dt>计量</dt><dd>{c1.metering}</dd>
              <dt>池容量</dt><dd>{c1.capacity}</dd>
            </dl>
            {c1Extra}
          </div>
        )}
        {c2 && (
          <div className="chan c2">
            <span className="tag">{c2.tag}</span>
            <dl className="kv">
              <dt>模型名前缀</dt><dd className="mono">{c2.prefix}</dd>
              <dt>上游</dt><dd>{c2.upstream}</dd>
              <dt>实现</dt><dd>{c2.impl}</dd>
              <dt>身份</dt><dd>{c2.identity}</dd>
              <dt>计量</dt><dd>{c2.metering}</dd>
              <dt>池容量</dt><dd>{c2.capacity}</dd>
            </dl>
          </div>
        )}
      </div>
    </>
  );
}

/** PAYG 兜底说明框：文案静态；statusSlot 由模式决定（mock 徽标 / live 占位）。 */
function PaygSection({ statusSlot }: { statusSlot: ReactNode }) {
  return (
    <div className="critbox" style={{ marginTop: 14 }}>
      <b>PAYG 兜底（显式分组，默认关闭）</b>：席位池耗尽、429、403、超时都不会静默切到按量付费。
      启用需显式分组 + 显式开关 + 预算告警（验收清单第 26 条）。当前状态：
      {statusSlot}
    </div>
  );
}

// ---------- live 区块 ----------

/** c1 卡内的健康状态区块：探测中 / 不可达占位 / 就绪或依赖故障。 */
function AdapterHealthSlot({ outcome }: { outcome?: AdapterHealthOutcome }) {
  if (outcome === undefined) {
    return <div className="note">健康状态探测中…</div>;
  }
  if (outcome.state === 'unreachable') {
    return (
      <MissingDataSource
        title="assistant-adapter 健康"
        reason={outcome.reason}
        source="assistant-adapter"
      />
    );
  }
  const { health } = outcome;
  const deps = `/health/ready · postgres ${health.dependencies.postgres} · redis ${health.dependencies.redis}`;
  if (health.status === 'ok') {
    return (
      <div className="note" data-testid="adapter-health">
        assistant-adapter 健康状态：<span className="badge b-warm">就绪</span>{' '}
        <span className="ref">{deps}</span>
      </div>
    );
  }
  return (
    <div className="note" data-testid="adapter-health">
      assistant-adapter 健康状态：<span className="badge b-frozen">依赖故障</span>{' '}
      <span className="ref">{deps}</span>
    </div>
  );
}

/** /v1/models 条目 → 模型表行：只有模型名有来源，其余列无来源显示「—」。 */
function toLiveModelRows(models: AdapterModel[]): ModelRow[] {
  return models.map((m) => ({ name: m.id, channel: '—', upstreamModel: '—', billing: '—', note: '—' }));
}

/** live 模型清单区块：auth 渲染 caller key 输入，error 走错误提示，ready 填 live 行。 */
function LiveModelsSection({
  outcome,
  rejection,
}: {
  outcome?: AdapterModelsOutcome;
  rejection: string | null;
}) {
  return (
    <>
      <h2>模型清单（New API 渠道视图）</h2>
      {outcome === undefined && (
        <div className="card">
          <p style={{ marginTop: 0 }}><AdapterSessionPill /></p>
          <div className="note">模型清单加载中…</div>
        </div>
      )}
      {outcome?.state === 'auth' && <AdapterTokenPrompt reason={rejection} />}
      {outcome?.state === 'error' && (
        <div className="card">
          <p style={{ marginTop: 0 }}><AdapterSessionPill /></p>
          <div className="critbox" role="alert">
            {outcome.reason}
          </div>
          <div className="note">排除故障后刷新页面，或重新输入 caller key 重试。</div>
        </div>
      )}
      {outcome?.state === 'ready' && (
        <div className="card">
          <p style={{ marginTop: 0 }}><AdapterSessionPill /></p>
          <PaginatedTable
            columns={modelColumns}
            rows={toLiveModelRows(outcome.models)}
            getRowKey={(r) => r.name}
            ariaLabel="模型清单分页"
          />
          <div className="note">
            模型名来自 assistant-adapter /v1/models（按 caller 授权 patterns 过滤）。通道、上游实际模型、
            计费与说明 adapter 未提供，显示「—」，不从演示数据抄值。
          </div>
        </div>
      )}
    </>
  );
}
