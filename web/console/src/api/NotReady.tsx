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
