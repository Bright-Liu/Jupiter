import { useState } from 'react';

import type { IssuedKey } from '../../api/index.js';
import { formatAdminTime } from '../../api/index.js';
import { CHANNEL_PATTERNS, type CallerFormState } from './form.js';

/**
 * 接入方表单卡（task 2.1、2.2）：创建、编辑、轮换三种形态共用一张卡。
 * - 创建：填接入方字段，提交后创建接入方并签发第一把 key；
 * - 编辑：字段预填自既有接入方，caller_id 不可改；
 * - 轮换：只针对既有接入方签发一把新 key，带可选的过期时刻。
 * 一次性 key 结果区域挂在卡内，明文只在那里渲染。
 */
export type CallerFormMode = 'create' | 'edit' | 'rotate';

/** 一次性 key 结果区域（design.md D5）：明文只在这里渲染，关闭即清除组件状态。 */
function OneTimeKeyArea({ issued, onClose }: { issued: IssuedKey; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(issued.secret);
      setCopied(true);
    } catch {
      // 无 Clipboard 权限时允许手动选择复制
      setCopied(false);
    }
  };
  return (
    <div className="onetime" style={{ marginTop: 12 }} data-testid="one-time-key">
      <b>APIKey 只显示这一次</b>
      <div className="keyval">{issued.secret}</div>
      <button type="button" className="btn pri sm" onClick={copy}>复制</button>{' '}
      {copied && <span className="note" style={{ margin: 0 }}>已复制到剪贴板</span>}{' '}
      <button type="button" className="btn sm" onClick={onClose}>我已保存，关闭</button>
      <div className="note">
        关闭后无法再次查看；数据库只存哈希。请立即把它配置到 New API 渠道。
        {issued.expiresAt !== null && <>这把 key 将在 {formatAdminTime(issued.expiresAt)} 过期。</>}
      </div>
    </div>
  );
}

const HEADING: Record<CallerFormMode, (targetId: string | null) => string> = {
  create: () => '登记接入方',
  edit: (targetId) => `编辑接入方 · ${targetId}`,
  rotate: (targetId) => `为 ${targetId} 生成新 key`,
};
const SUBMIT_LABEL: Record<CallerFormMode, string> = {
  create: '创建并生成 APIKey',
  edit: '保存编辑',
  rotate: '生成新 key',
};
const CANCEL_LABEL: Record<CallerFormMode, string> = {
  create: '取消',
  edit: '取消编辑',
  rotate: '取消',
};
const HINT: Record<CallerFormMode, string> = {
  create: '创建接入方后立即签发第一把 key',
  edit: 'caller_id 创建后不可修改',
  rotate: '新旧 key 短期同时有效，确认新 key 可用后再吊销旧 key',
};

export function CallerForm({
  mode,
  targetId,
  form,
  onFormChange,
  expiry,
  onExpiryChange,
  canWrite,
  busy,
  issuedKey,
  onSubmit,
  onCancel,
  onCloseKey,
}: {
  mode: CallerFormMode;
  /** 编辑或轮换的目标接入方标识。 */
  targetId: string | null;
  form: CallerFormState;
  onFormChange: (next: CallerFormState) => void;
  /** key 的过期时刻，datetime-local 控件的原始值；空串表示永不过期。 */
  expiry: string;
  onExpiryChange: (value: string) => void;
  canWrite: boolean;
  busy: boolean;
  issuedKey: IssuedKey | null;
  onSubmit: () => void;
  onCancel: () => void;
  onCloseKey: () => void;
}) {
  const disabled = !canWrite || busy;
  const toggleChannel = (channel: 'ch1' | 'ch2') => {
    if (!disabled) onFormChange({ ...form, [channel]: !form[channel] });
  };
  const channelChip = (channel: 'ch1' | 'ch2', label: string) => (
    <span
      role="button"
      tabIndex={0}
      aria-pressed={form[channel]}
      className={`chip clickable${form[channel] ? ' on' : ''}`}
      onClick={() => toggleChannel(channel)}
      onKeyDown={(e) => e.key === 'Enter' && toggleChannel(channel)}
    >
      {label}
    </span>
  );

  return (
    <div className="card">
      <h3>{HEADING[mode](targetId)}</h3>
      {mode !== 'rotate' && (
        <>
          <div className="fieldrow">
            <label htmlFor="f-callerId">caller_id</label>
            <input
              id="f-callerId"
              value={form.callerId}
              disabled={mode !== 'create' || disabled}
              onChange={(e) => onFormChange({ ...form, callerId: e.target.value })}
              placeholder="caller-xxx"
            />
          </div>
          <div className="fieldrow">
            <label htmlFor="f-display">显示名称</label>
            <input
              id="f-display"
              value={form.displayName}
              disabled={disabled}
              onChange={(e) => onFormChange({ ...form, displayName: e.target.value })}
            />
          </div>
          <div className="fieldrow">
            <label htmlFor="f-owner">负责人</label>
            <input
              id="f-owner"
              value={form.owner}
              disabled={disabled}
              onChange={(e) => onFormChange({ ...form, owner: e.target.value })}
            />
          </div>
          <div className="fieldrow">
            <label>允许通道</label>
            {channelChip('ch2', `通道二 ${CHANNEL_PATTERNS.ch2}`)}{' '}
            {channelChip('ch1', `通道一 ${CHANNEL_PATTERNS.ch1}`)}
          </div>
          <div className="fieldrow">
            <label htmlFor="f-models">其他模型授权（每行一个）</label>
            <textarea
              id="f-models"
              rows={2}
              value={form.extraModels}
              disabled={disabled}
              onChange={(e) => onFormChange({ ...form, extraModels: e.target.value })}
              placeholder="精确模型名，或以 * 结尾的前缀"
            />
          </div>
          <div className="fieldrow">
            <label htmlFor="f-rpm">RPM 上限</label>
            <input
              id="f-rpm"
              inputMode="numeric"
              value={form.rpm}
              disabled={disabled}
              onChange={(e) => onFormChange({ ...form, rpm: e.target.value })}
            />
          </div>
          <div className="fieldrow">
            <label htmlFor="f-conc">并发回合上限</label>
            <input
              id="f-conc"
              inputMode="numeric"
              value={form.concurrency}
              disabled={disabled}
              onChange={(e) => onFormChange({ ...form, concurrency: e.target.value })}
            />
          </div>
          <div className="fieldrow">
            <label htmlFor="f-ip">来源 IP / 网段（可选）</label>
            <textarea
              id="f-ip"
              rows={2}
              value={form.allowedCidrs}
              disabled={disabled}
              onChange={(e) => onFormChange({ ...form, allowedCidrs: e.target.value })}
              placeholder="10.20.0.0/16，留空表示不限制"
            />
          </div>
        </>
      )}
      {mode !== 'edit' && (
        <div className="fieldrow">
          <label htmlFor="f-expiry">过期时刻（可选）</label>
          <input
            id="f-expiry"
            type="datetime-local"
            value={expiry}
            disabled={disabled}
            onChange={(e) => onExpiryChange(e.target.value)}
          />
        </div>
      )}
      <div style={{ marginTop: 10 }}>
        <button type="button" className="btn pri" disabled={disabled} onClick={onSubmit}>
          {busy ? '处理中…' : SUBMIT_LABEL[mode]}
        </button>{' '}
        {mode !== 'create' && (
          <button type="button" className="btn" disabled={busy} onClick={onCancel}>
            {CANCEL_LABEL[mode]}
          </button>
        )}
        <span className="note" style={{ marginLeft: 8 }}>{HINT[mode]}</span>
      </div>
      {issuedKey && <OneTimeKeyArea issued={issuedKey} onClose={onCloseKey} />}
    </div>
  );
}
