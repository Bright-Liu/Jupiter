import type { AdminAuditRecord, CallersPageData, CallerKeyRecord } from '../../api/index.js';
import { CALLER_KEY_STATUS_LABELS, formatAdminTime } from '../../api/index.js';
import { PaginatedTable, type Column } from '../../pagination/index.js';

/**
 * 「创建与轮换 APIKey」子视图下方的两张记录表（task 2.1、2.2）。
 * - 密钥表：全部接入方的 key 元数据，admin 可在此吊销；
 * - 审计表：管理 API 的审计查询结果，仅 admin 角色可查。
 * 两张都是记录列表，走通用分页器。
 */

interface KeyRow {
  callerId: string;
  key: CallerKeyRecord;
}

const KEY_STATUS_TONE: Record<CallerKeyRecord['status'], string> = {
  active: 'b-warm',
  'pending-revoke': 'b-cool',
  revoked: 'b-cold',
};

function expiryText(expiresAt: string | null): string {
  return expiresAt === null ? '永不过期' : formatAdminTime(expiresAt);
}

const keyColumns = (
  canWrite: boolean,
  busy: boolean,
  onRevoke: (callerId: string, keyId: string) => void,
): Column<KeyRow>[] => {
  const columns: Column<KeyRow>[] = [
    { key: 'callerId', header: 'caller_id', cellClass: 'mono' },
    { key: 'keyId', header: 'key 标识', render: (r) => <span className="mono">{r.key.keyId}</span> },
    { key: 'prefix', header: '前缀', render: (r) => <span className="mono">{r.key.prefix}</span> },
    { key: 'createdAt', header: '创建时间', cellClass: 'mono' },
    { key: 'expiresAt', header: '过期时刻', render: (r) => expiryText(r.key.expiresAt) },
    { key: 'lastUsed', header: '最近使用' },
    {
      key: 'status',
      header: '状态',
      render: (r) => <span className={`badge ${KEY_STATUS_TONE[r.key.status]}`}>{CALLER_KEY_STATUS_LABELS[r.key.status]}</span>,
    },
  ];
  if (canWrite) {
    columns.push({
      key: 'actions',
      header: '动作',
      render: (r) =>
        r.key.status === 'revoked' ? null : (
          <button type="button" className="btn sm" disabled={busy} onClick={() => onRevoke(r.callerId, r.key.keyId)}>
            吊销
          </button>
        ),
    });
  }
  return columns;
};

const auditColumns: Column<AdminAuditRecord>[] = [
  { key: 'createdAt', header: '时间', render: (e) => formatAdminTime(e.createdAt) },
  { key: 'actor', header: '操作者', cellClass: 'mono' },
  { key: 'actorRole', header: '角色' },
  { key: 'action', header: '动作', cellClass: 'mono' },
  { key: 'callerId', header: 'caller_id', cellClass: 'mono', render: (e) => e.callerId ?? '—' },
  { key: 'keyId', header: 'key 标识', render: (e) => (e.keyId === null ? '—' : <span className="mono">{e.keyId}</span>) },
  { key: 'sourceIp', header: '来源 IP', cellClass: 'mono', render: (e) => e.sourceIp ?? '—' },
  { key: 'correlationId', header: '关联 ID', cellClass: 'mono', render: (e) => e.correlationId ?? '—' },
];

export function KeyAuditTables({
  data,
  canWrite,
  busy,
  onRevoke,
}: {
  data: CallersPageData;
  canWrite: boolean;
  busy: boolean;
  onRevoke: (callerId: string, keyId: string) => void;
}) {
  const keyRows: KeyRow[] = data.callers.flatMap((caller) =>
    caller.keys.map((key) => ({ callerId: caller.callerId, key })),
  );
  return (
    <div className="card" style={{ marginTop: 14 }}>
      <h3>密钥与审计记录</h3>
      <PaginatedTable
        columns={keyColumns(canWrite, busy, onRevoke)}
        rows={keyRows}
        getRowKey={(r) => `${r.callerId}/${r.key.keyId}`}
        ariaLabel="密钥审计分页"
        emptyText="还没有 key"
      />
      <h3 style={{ marginTop: 14 }}>管理操作审计</h3>
      {data.audit === undefined && (
        <div className="note">mock 模式不产生管理审计。live 模式下这里展示管理 API 的审计查询结果。</div>
      )}
      {data.audit === null && (
        <div className="note">审计查询仅 admin 角色可用，当前凭证是 ops 只读角色。</div>
      )}
      {Array.isArray(data.audit) && (
        <PaginatedTable
          columns={auditColumns}
          rows={data.audit}
          getRowKey={(e) => e.auditId}
          ariaLabel="管理审计分页"
          emptyText="暂无审计事件"
        />
      )}
    </div>
  );
}
