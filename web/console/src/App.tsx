import { getApiMode } from './api/client.js';
import { AdminSessionPill } from './api/index.js';
import { TABS } from './router/route.js';
import { useHashRoute } from './router/useHashRoute.js';
import { AlertsPage } from './pages/alerts/AlertsPage.js';
import { CapacityPage } from './pages/capacity/CapacityPage.js';
import { ChannelsPage } from './pages/channels/ChannelsPage.js';
import { CallersPage } from './pages/callers/CallersPage.js';
import { LedgerPage } from './pages/ledger/LedgerPage.js';
import { OverviewPage } from './pages/overview/OverviewPage.js';
import { PolicyPage } from './pages/policy/PolicyPage.js';
import { PoolPage } from './pages/pool/PoolPage.js';
import { RequestsPage } from './pages/requests/RequestsPage.js';

/**
 * 应用壳：九页签布局 + 手写 hash 路由（design.md D1）。
 * 页面目录见各 pages/<页>/；跨页共享只有 router、pagination、api（design.md D2）。
 */
export function App() {
  const [route, navigate] = useHashRoute();
  const mode = getApiMode();
  return (
    <>
      <header className="app-header">
        <h1>坐席池化平台 · 管理控制台</h1>
        <span className="pill" data-testid="api-mode">{mode === 'live' ? '数据源 · live' : '数据源 · mock'}</span>
        {mode === 'live' && <AdminSessionPill />}
        <span className="pill">轮换策略 · 试点</span>
        <span className="pill">3 Pod × 12 槽位</span>
        <span className="right">对照文档：seat_pool_production_design.md</span>
      </header>
      <nav className="app-nav" aria-label="页签导航">
        {TABS.map((t) => (
          <button
            key={t.key}
            type="button"
            className={route.tab === t.key ? 'active' : ''}
            onClick={() => navigate(t.key, t.subviews[0]?.key)}
          >
            {t.label}
          </button>
        ))}
      </nav>
      <main>
        {route.tab === 'overview' && <OverviewPage />}
        {route.tab === 'pool' && <PoolPage view={route.view} navigate={navigate} />}
        {route.tab === 'policy' && <PolicyPage />}
        {route.tab === 'capacity' && <CapacityPage />}
        {route.tab === 'channels' && <ChannelsPage />}
        {route.tab === 'ledger' && <LedgerPage view={route.view} navigate={navigate} />}
        {route.tab === 'requests' && <RequestsPage />}
        {route.tab === 'alerts' && <AlertsPage />}
        {route.tab === 'callers' && <CallersPage view={route.view} navigate={navigate} />}
      </main>
      <footer className="app-footer">
        页面原型对应关系——总览：§6.3 运行形态与 §8.3 槽位模型 · 坐席池：§6.2 状态机 · 调度策略：§6.3 两策略与三叠加判据 ·
        容量与弹性：§8.3 槽位管理、§12.1 连续性 SLO · 通道与模型：§3/§4/§7.1 · 台账：§12.2 与 §4.1 落点五 ·
        请求监控：§4.1 请求级明细 · 告警：§6.2 403 分类与 §12.3 · 接入方与 APIKey：§4.2 职责边界、§4.3 多实例鉴权。
      </footer>
    </>
  );
}
