import { useSyncExternalStore } from 'react';

/**
 * assistant-adapter caller key 会话（task 4.3）。
 *
 * 与 admin-session.ts 平行的独立凭证平面：这里保存的是调 assistant-adapter
 * /v1/models 用的 sk-seat- caller key，与管理 token 完全独立，互不读写，
 * 不混用任何存储变量。token 只保存在本模块的内存变量里，页面刷新后需要
 * 重新输入；绝不使用任何浏览器持久化存储。
 *
 * adapter caller key 没有角色概念（管理面的 admin/ops 区分不适用），因此
 * 会话视图不含 role，也没有降级语义。
 */
export interface AdapterSessionView {
  hasToken: boolean;
  /** 每次凭证变化加一，供页面作为重新渲染的触发条件。 */
  version: number;
  /** 只统计凭证的设置与清除。 */
  credentialVersion: number;
  /** 最近一次被 adapter 以 401 拒绝的原因；成功设置新凭证后清空。 */
  rejection: string | null;
}

let token: string | null = null;
let rejection: string | null = null;
let version = 0;
let credentialVersion = 0;
let snapshot: AdapterSessionView = { hasToken: false, version, credentialVersion, rejection };
const listeners = new Set<() => void>();

function commit(): void {
  version += 1;
  snapshot = { hasToken: token !== null, version, credentialVersion, rejection };
  for (const listener of [...listeners]) listener();
}

/** 当前 caller key；仅供 adapter API 客户端拼 Authorization 头。 */
export function getAdapterToken(): string | null {
  return token;
}

/** 当前会话视图。 */
export function getAdapterSession(): AdapterSessionView {
  return snapshot;
}

/** 保存 caller key：只写内存变量。只含空白的输入等同清除。 */
export function setAdapterToken(value: string): void {
  const trimmed = value.trim();
  token = trimmed.length > 0 ? trimmed : null;
  rejection = null;
  credentialVersion += 1;
  commit();
}

/** 清除 caller key；reason 记录被拒绝的原因，供输入界面提示。 */
export function clearAdapterToken(reason: string | null = null): void {
  token = null;
  rejection = reason;
  credentialVersion += 1;
  commit();
}

/** 回到模块初态，等价于页面刷新后的状态。测试间隔离用。 */
export function resetAdapterSession(): void {
  token = null;
  rejection = null;
  credentialVersion += 1;
  commit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): AdapterSessionView {
  return snapshot;
}

/** 订阅会话视图；凭证变化时组件重新渲染。 */
export function useAdapterSession(): AdapterSessionView {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
