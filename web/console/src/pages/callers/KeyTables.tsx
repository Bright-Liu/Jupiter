import { useEffect, useState } from 'react';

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

/** 吊销待确认态无后续操作时的自动退回时长（列表页与密钥表共用）。 */
export const REVOKE_CONFIRM_RESET_MS = 5000;

function expiryText(expiresAt: string | null): string {
  return expiresAt === null ? '永不过期' : formatAdminTime(expiresAt);
}

/** 密钥行的唯一标识，与表格 getRowKey 同形。 */
function rowKeyOf(row: KeyRow): string {
  return `${row.callerId}/${row.key.keyId}`;
}

const keyColumns = (
  canWrite: boolean,
  busy: boolean,
  pendingRevoke: string | null,
  onRevokeClick: (row: KeyRow) => void,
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
      render: (r) => {
        if (r.key.status === 'revoked') return null;
        // 两段式确认：第一次点击只进入待确认态，第二次点击才发起吊销
        const confirming = pendingRevoke === rowKeyOf(r);
        return (
          <button
            type="button"
            className="btn sm"
            disabled={busy}
            aria-label={confirming ? `确认吊销 key ${r.key.keyId}` : `吊销 key ${r.key.keyId}`}
            onClick={() => onRevokeClick(r)}
          >
            {confirming ? '确认吊销' : '吊销'}
          </button>
        );
      },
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
  // 吊销两段式确认：当前待确认目标的行键，null 为无；同一时刻最多一把 key 待确认
  const [pendingRevoke, setPendingRevoke] = useState<string | null>(null);

  const keyRows: KeyRow[] = data.callers.flatMap((caller) =>
    caller.keys.map((key) => ({ callerId: caller.callerId, key })),
  );

  // 待确认 5 秒无操作自动退回普通态；目标切换时旧计时器随 cleanup 作废，新目标重新计时
  useEffect(() => {
    if (pendingRevoke === null) return;
    const timer = window.setTimeout(() => setPendingRevoke(null), REVOKE_CONFIRM_RESET_MS);
    return () => window.clearTimeout(timer);
  }, [pendingRevoke]);

  // 待确认的 key 不在列表里时（重取后已吊销或被移除）清除待确认态
  useEffect(() => {
    if (pendingRevoke !== null && !keyRows.some((row) => rowKeyOf(row) === pendingRevoke)) {
      setPendingRevoke(null);
    }
  }, [keyRows, pendingRevoke]);

  /** 第一次点击进入待确认态；对待确认目标再点一次才发起吊销。 */
  const handleRevokeClick = (row: KeyRow) => {
    const rowKey = rowKeyOf(row);
    if (pendingRevoke !== rowKey) {
      setPendingRevoke(rowKey);
      return;
    }
    // 发起前先退回普通态，busy 与重取带来的状态变化不携带旧待确认
    setPendingRevoke(null);
    onRevoke(row.callerId, row.key.keyId);
  };

  return (
    <div className="card" style={{ marginTop: 14 }}>
      <h3>密钥与审计记录</h3>
      <PaginatedTable
        columns={keyColumns(canWrite, busy, pendingRevoke, handleRevokeClick)}
        rows={keyRows}
        getRowKey={(r) => rowKeyOf(r)}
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
