// mock fixtures：导入即注册（design D3，页面自持 fixtures 与注册）
import "./data.js";
import { NotReadyPlaceholder, usePageData, type ChannelsData } from '../../api/index.js';
import { PaginatedTable, type Column } from '../../pagination/index.js';

type ModelRow = ChannelsData['modelCatalog'][number];
const modelColumns: Column<ModelRow>[] = [
  { key: 'name', header: '模型名', cellClass: 'mono' },
  { key: 'channel', header: '通道' },
  { key: 'upstreamModel', header: '上游实际模型', cellClass: 'mono' },
  { key: 'billing', header: '计费' },
  { key: 'note', header: '说明' },
];

/** 通道与模型页：系统拓扑、两条通道状态卡、模型清单（New API 渠道视图）。 */
export function ChannelsPage() {
  const result = usePageData<ChannelsData>('channels');
  if (result.status === 'not_ready') {
    return <NotReadyPlaceholder page="通道与模型" reason={result.reason} />;
  }
  if (result.status === 'loading') {
    return <div className="note">加载中…</div>;
  }
  const d = result.data;
  const c1 = d.channels.find((x) => x.key === 'c1');
  const c2 = d.channels.find((x) => x.key === 'c2');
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

      <h2>模型清单（New API 渠道视图）</h2>
      <div className="card">
        <PaginatedTable columns={modelColumns} rows={d.modelCatalog} getRowKey={(r) => r.name} ariaLabel="模型清单分页" />
        <div className="note">
          白名单只有 Gemini 系：Claude 系经 agy 恒按量计费不扣坐席额度，永不进白名单（§7.1 硬约束）。
        </div>
      </div>

      <div className="critbox" style={{ marginTop: 14 }}>
        <b>PAYG 兜底（显式分组，默认关闭）</b>：席位池耗尽、429、403、超时都不会静默切到按量付费。
        启用需显式分组 + 显式开关 + 预算告警（验收清单第 26 条）。当前状态：
        <span className="badge b-frozen">{d.paygEnabled ? '已开启' : '已关闭'}</span>
      </div>
    </>
  );
}
