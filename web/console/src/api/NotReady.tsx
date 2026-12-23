/**
 * 未就绪占位组件（task 1.4）：live 模式下未接线页面展示原因，
 * 不渲染任何伪造数据。
 */
export function NotReadyPlaceholder({ page, reason }: { page: string; reason: string }) {
  return (
    <div className="notready" role="status" data-testid="not-ready">
      <b>{page} · 后端未接线</b>
      <div className="why">{reason}</div>
      <div className="why">live 模式下该页面尚未接入真实 API，不展示模拟数据。</div>
    </div>
  );
}

/**
 * 块级「数据源未提供」占位（design D5）：页面已接线，但后端 API 没有该表或
 * 该子视图对应的数据源。与页面级 NotReadyPlaceholder 区分——页面级表示整页
 * 未接线，块级只替换页面里的一个块，缺列则直接显示「—」不占块。
 * source 说明是哪个后端没提供（缺省台账 API；task 4.3 起通道页的 adapter
 * 区块传 assistant-adapter）。
 */
export function MissingDataSource({
  title,
  reason,
  source = '台账 API',
}: {
  title: string;
  reason: string;
  source?: string;
}) {
  return (
    <div className="notready" role="status" data-testid="missing-data">
      <b>{title} · 数据源未提供</b>
      <div className="why">{reason}</div>
      <div className="why">{source}未提供该数据源。</div>
    </div>
  );
}
