import { render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '../../App.js';
import { resetAdminSession, setAdminToken } from '../../api/admin-session.js';
import {
  ADMIN_TOKEN,
  errorBody,
  installFakeAdminApi,
  jsonResponse,
  requestsTo,
  type FakeAdminApi,
} from '../../testing/fakeAdminApi.js';
import { OVERVIEW } from './data.js';

/**
 * 总览页 live 接线（complete-console-operations task 2.1.4）的浏览器级测试。
 *
 * 以 live 模式渲染整个应用，用假管理 API 替换全局 fetch（快照/建议/身份/接入方
 * 都走假服务，不发真实网络请求）。重点验证「不伪造数据」：运行形态与关键数字
 * 只投影响应已有字段，桩源带「桩数据/待校准」角标，逐日序列与当日金额渲染
 * 「数据源未提供」占位，Pod 表缺列「—」，mock fixtures 的演示值不进 live 视图。
 * 台账聚合不在本替身内：日池两节点按容错路径显示「—」+「估算」角标。
 */
let api: FakeAdminApi;

beforeEach(() => {
  vi.stubEnv('VITE_API_MODE', 'live');
  api = installFakeAdminApi();
  setAdminToken(ADMIN_TOKEN);
});

afterEach(() => {
  api.uninstall();
  resetAdminSession();
  window.location.hash = '';
  vi.unstubAllEnvs();
});

/** 打开应用并切到总览页。 */
function openOverview(): void {
  window.location.hash = '#tab=overview';
  render(<App />);
}

/** 取运行形态图中含指定说明文字的节点（class 选择器不在标签名映射内，需显式收窄）。 */
function nodeOf(caption: string): HTMLElement {
  const node = screen.getByText(caption).closest<HTMLElement>('.fnode');
  if (!node) throw new Error(`${caption} 不在运行形态节点内`);
  return node;
}

/** 取关键数字卡（含指定说明文字的 .card.stat）。 */
function statCardOf(sub: string): HTMLElement {
  const card = screen.getByText(sub).closest<HTMLElement>('.card');
  if (!card) throw new Error(`${sub} 不在关键数字卡内`);
  return card;
}

describe('live：运行形态与关键数字投影 fake 快照', () => {
  it('七态计数、槽位与接入方投影自快照/身份/接入方端点，fixtures 演示值不出现', async () => {
    openOverview();

    // 先等快照闸门放行（加载中不渲染运行形态节点），再取节点断言
    expect(await screen.findByText('6 / 36')).toBeInTheDocument();

    // 种子 12 身份七态全覆盖：储备 3、忙 2、暖 2、冷 1、限速 1、冷却 2、冻结 1；
    // 在岗 = 快照 actual_active（占槽位四态合计 6），槽位 36 = 3 Pod × 12
    // 「在岗 6」的 6 在嵌套 span.mono 内，getByText 不拼接跨元素文本，改断言 <b> 的 textContent
    const activeNode = nodeOf('3 Pod × 12 槽位；每个在岗身份绑一个官方 agy 进程');
    expect(activeNode.querySelector('b')?.textContent).toBe('在岗 6 / 物理槽位 36');
    expect(within(nodeOf('已登记未登入，不占槽位')).getByText('3')).toBeInTheDocument();
    expect(within(nodeOf('已退出，等冷却截止，不占槽位')).getByText('2')).toBeInTheDocument();
    expect(within(nodeOf('条款 403 / 管理员锁定，需人工介入')).getByText('1')).toBeInTheDocument();

    // 关键数字：激活/槽位带激活目标（config 32）、储备卡带登记身份总数、接入方=列表长度
    expect(screen.getByText('6 / 36')).toBeInTheDocument();
    expect(screen.getByText('激活身份 / 物理槽位 · 激活目标 32')).toBeInTheDocument();
    expect(screen.getByText('储备身份数 · 登记身份共 12 个')).toBeInTheDocument();
    expect(within(statCardOf('接入方（New API 实例）')).getByText('2')).toBeInTheDocument();
    expect(within(statCardOf('粘滞绑定（会话钉住身份）')).getByText('5')).toBeInTheDocument();
    expect(within(statCardOf('近一小时重绑次数')).getByText('1')).toBeInTheDocument();

    // fixtures 的演示值不得进入 live 视图
    expect(screen.queryByText('3,842')).not.toBeInTheDocument();
    expect(screen.queryByText('5.8 次/天')).not.toBeInTheDocument();
    expect(screen.queryByText('2.4 小时')).not.toBeInTheDocument();
  });

  it('桩源数字卡带「桩数据/待校准」角标，title 透传 data_quality 注记原文', async () => {
    openOverview();
    await screen.findByText('6 / 36');

    // queue 与 logins 两个桩源各有角标；cache 注记无对应数字卡，不重复展示
    expect(screen.getAllByText('桩数据/待校准')).toHaveLength(2);
    expect(screen.getByTitle(/dispatch_rejects_no_queue_subsystem/)).toBeInTheDocument();
    expect(screen.getByTitle(/login_pipeline_not_wired_stub/)).toBeInTheDocument();
    expect(screen.getByText('队列深度 · 派单等待 p95 —')).toBeInTheDocument();
  });

  it('周转率与平均在岗时长无数据源显示「—」，当日消耗估算卡渲染块级占位', async () => {
    openOverview();
    await screen.findByText('6 / 36');

    expect(screen.getByTitle(/周转率需要按槽位的逐日换身份序列/)).toHaveTextContent('—');
    expect(screen.getByTitle(/在岗时长需要登入\/退出事件序列/)).toHaveTextContent('—');
    // getByText 只命中 <b> 标题本身，取整块 .notready 容器断言 reason 与 source
    const costCard = screen.getByText('当日消耗估算 · 数据源未提供').closest('.notready');
    if (!costCard) throw new Error('当日消耗估算占位不在块级容器内');
    expect(costCard).toHaveTextContent('台账只有 token 与查询次数，没有金额端点');
    expect(costCard).toHaveTextContent('complete-ledger-pipeline');
  });

  it('日池两节点带「估算」角标与 E8 口径说明；台账不可用时按容错显示「—」', async () => {
    // 本测试替身只模拟管理面：台账聚合请求落空，日池估算按容错路径降级
    api.failures.set('GET /ledger/v1/aggregate/identities', () =>
      jsonResponse(503, errorBody('internal_error', 'ledger unavailable', 'req_ledger503')),
    );
    openOverview();

    // 先等快照闸门放行（日池容错降级为「—」），再取节点断言
    expect(await screen.findByText('6 / 36')).toBeInTheDocument();
    const dailyActiveNode = nodeOf('assistant-adapter 按当日余量选身份，活跃集合随需求伸缩');
    expect(within(dailyActiveNode).getByText('—')).toBeInTheDocument();
    expect(within(dailyActiveNode).getByText('估算')).toBeInTheDocument();
    const dailyExhaustedNode = nodeOf('停派新会话，次日窗口重置自动恢复，无冷却态');
    expect(within(dailyExhaustedNode).getByText('—')).toBeInTheDocument();
    expect(within(dailyExhaustedNode).getByText('估算')).toBeInTheDocument();
    // 口径说明指到 E8（add-seat-pool-scheduling 5.5）
    expect(screen.getAllByTitle(/日池口径待 E8/).length).toBeGreaterThanOrEqual(2);
    // 台账不可用不拖垮同一次取数的其余数字
    expect(screen.getByText('6 / 36')).toBeInTheDocument();
  });
});

describe('live：储备消耗预测区', () => {
  it('熔断生效时建议条渲染 hold 动作与停止条件，逐日格替换为数据源占位', async () => {
    // 种子最新熔断事件是 channel_frozen：建议为 hold（停止扩容）
    openOverview();

    expect(await screen.findByText('持有不动')).toBeInTheDocument();
    expect(screen.getByText(/熔断生效/)).toBeInTheDocument();
    expect(screen.getByText('停止条件：breaker_active')).toBeInTheDocument();
    expect(screen.getByText('manual')).toBeInTheDocument();
    // 区域标题旁固定估算标识
    expect(screen.getByText('估算 · 待 E4/E7 校准')).toBeInTheDocument();
    // mock 的 14 格演示序列不进 live 视图；逐日序列渲染块级占位
    expect(screen.queryByText('+7')).not.toBeInTheDocument();
    const missing = screen.getAllByTestId('missing-data');
    expect(missing.some((el) => el.textContent?.includes('逐日储备消耗序列'))).toBe(true);
    expect(missing.some((el) => el.textContent?.includes('complete-capacity-runtime'))).toBe(true);
  });

  it('无熔断时建议为上调激活目标：建议步长来自 suggested_step，上限校验通过不显示未通过项', async () => {
    // 移除种子里的熔断事件（event_id=3 channel_frozen），建议回到 raise_active_target
    api.events.splice(0, api.events.length, api.events[0]!, api.events[1]!);
    openOverview();

    expect(await screen.findByText('上调激活目标')).toBeInTheDocument();
    expect(screen.getByText(/建议步长 \+4/)).toBeInTheDocument();
    expect(screen.getByText(/排队会话存在且可派并发余量不足/)).toBeInTheDocument();
    expect(screen.queryByText(/未通过上限校验/)).not.toBeInTheDocument();
  });

  it('建议模式 off 时显示「暂无建议」空态', async () => {
    api.capacityConfig.mode = 'off';
    openOverview();

    expect(await screen.findByText('暂无建议')).toBeInTheDocument();
    expect(screen.queryByText('持有不动')).not.toBeInTheDocument();
    expect(screen.queryByText('上调激活目标')).not.toBeInTheDocument();
  });
});

describe('live：Pod 槽位分布与准入状态', () => {
  it('Pod 表只投影 pod/slots 两列，缺列「—」并说明逐 Pod 聚合端点缺口', async () => {
    openOverview();

    expect(await screen.findByText('seat-agent-7d2k')).toBeInTheDocument();
    const row = screen.getByText('seat-agent-7d2k').closest('tr');
    if (!row) throw new Error('seat-agent-7d2k 不在表格行内');
    expect(within(row).getAllByText('—')).toHaveLength(5);
    expect(within(row).getByText('12')).toBeInTheDocument();
    // fixtures 的逐 Pod 状态与内存演示值不进 live 视图
    expect(screen.queryByText('5.1 / 8 GB')).not.toBeInTheDocument();
    expect(screen.getByText(/逐 Pod 状态聚合端点/)).toBeInTheDocument();
    // 准入状态 E1-E7 常量表照常渲染（两模式同一份）
    expect(screen.getByText('配额口径与 agy -p /usage，调度策略前置')).toBeInTheDocument();
  });
});

describe('live：闸门与空态', () => {
  it('请求 pending 时显示加载态，不渲染半截数据', async () => {
    // 永不应答的容量快照：snapshot 与 pods 两块停在加载态
    api.failures.set('GET /admin/v1/capacity', () => new Promise<Response>(() => {}) as unknown as Response);
    openOverview();

    expect((await screen.findAllByText('加载中…')).length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText('6 / 36')).not.toBeInTheDocument();
    expect(screen.queryByText('3,842')).not.toBeInTheDocument();
  });

  it('capacity 快照 401：清凭证回 token 输入，提示带错误码', async () => {
    api.failures.set('GET /admin/v1/capacity', () =>
      jsonResponse(401, errorBody('admin_unauthorized', 'admin credentials required', 'req_ov401')),
    );
    openOverview();

    const prompts = await screen.findAllByTestId('admin-token-prompt');
    expect(prompts.length).toBeGreaterThanOrEqual(1);
    expect(prompts[0]).toHaveTextContent('admin_unauthorized');
    expect(prompts[0]).toHaveTextContent('重新输入');
    // 401 后传输层已清凭证：头部会话回「未输入」
    expect(screen.getByTestId('admin-session')).toHaveTextContent('未输入');
    // 被拒请求原本带着凭证（清凭证发生在响应之后）
    expect(requestsTo(api, 'GET', '/admin/v1/capacity')[0]?.authorization).toBe(`Bearer ${ADMIN_TOKEN}`);
  });

  it('capacity 快照报 500：错误条呈现管理面文案与关联 ID，不渲染占位数据', async () => {
    api.failures.set('GET /admin/v1/capacity', () =>
      jsonResponse(500, errorBody('internal_error', 'internal server error', 'req_ov500')),
    );
    openOverview();

    // snapshot 与 pods 两块共用该失败路由：错误条各渲染一份
    const alerts = await screen.findAllByRole('alert');
    expect(alerts[0]).toHaveTextContent('internal_error');
    expect(alerts[0]).toHaveTextContent('req_ov500');
    expect(screen.queryByText('3,842')).not.toBeInTheDocument();
  });
});

describe('mock 模式回归：fixtures 渲染零变化', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_API_MODE', 'mock');
  });

  it('总览页照旧渲染 fixtures：演示值、14 格与完整 Pod 表都在', async () => {
    openOverview();

    // 运行形态与储备卡都是 3,842（fixtures 演示值）
    expect((await screen.findAllByText('3,842')).length).toBe(2);
    expect(screen.getByText('5.8 次/天')).toBeInTheDocument();
    expect(screen.getByText('2.4 小时')).toBeInTheDocument();
    // 14 格 forecast 网格保留（+7 是缺口格）
    expect(screen.getAllByText('+7')).toHaveLength(1);
    // Pod 表整行 fixtures
    expect(screen.getByText('5.1 / 8 GB')).toBeInTheDocument();
    expect(within(screen.getByText('seat-agent-7c9f').closest('tr') as HTMLElement).getByText('6')).toBeInTheDocument();
    // 准入状态常量表照旧
    expect(screen.getByText('E4, E6, E7')).toBeInTheDocument();
    // 无 live 专属元素
    expect(screen.queryByTestId('missing-data')).not.toBeInTheDocument();
    expect(screen.queryAllByText('估算')).toHaveLength(0);
    expect(screen.queryByText('估算 · 待 E4/E7 校准')).not.toBeInTheDocument();
    expect(screen.queryByTestId('admin-token-prompt')).not.toBeInTheDocument();
  });

  it('fixtures 数值未被本 change 改动', () => {
    expect(OVERVIEW.runShape).toEqual({
      reserve: 3842,
      active: 32,
      slots: 36,
      cooldown: 118,
      frozen: 1,
      dailyActive: 24,
      dailyExhausted: 6,
    });
    expect(OVERVIEW.podRows).toHaveLength(3);
    expect(OVERVIEW.forecast).toHaveLength(14);
  });
});
