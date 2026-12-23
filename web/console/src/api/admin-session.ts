import { useSyncExternalStore } from 'react';

/**
 * 管理员会话（design.md D4，spec「凭证与密钥安全」）。
 *
 * token 只保存在本模块的内存变量里。页面刷新会重新加载模块，变量回到初值，
 * 控制台因此要求重新输入；这里绝不使用任何浏览器持久化存储。
 *
 * 角色识别：管理 API 没有查询自身角色的接口，新 token 先按 admin 假设，
 * 收到 403 admin_forbidden 才降级为 ops 只读。服务端权限始终是权威，
 * 前端的只读视图只是展示层优化。
 */
export type AdminRole = 'admin' | 'ops';

/** React 与非 React 代码可见的会话视图。不含 token 本体，凭证值不进入组件树。 */
export interface AdminSessionView {
  hasToken: boolean;
  role: AdminRole;
  /** 每次凭证或角色变化加一，供页面作为重新渲染的触发条件。 */
  version: number;
  /** 只统计凭证的设置与清除。降级为只读不改变它，页面不会因此重取数据。 */
  credentialVersion: number;
  /** 最近一次被管理 API 以 401 拒绝的原因；成功设置新凭证后清空。 */
  rejection: string | null;
}

let token: string | null = null;
let role: AdminRole = 'admin';
let rejection: string | null = null;
let version = 0;
let credentialVersion = 0;
let snapshot: AdminSessionView = { hasToken: false, role, version, credentialVersion, rejection };
const listeners = new Set<() => void>();

function commit(): void {
  version += 1;
  snapshot = { hasToken: token !== null, role, version, credentialVersion, rejection };
  for (const listener of [...listeners]) listener();
}

/** 当前 token；仅供管理 API 客户端拼 Authorization 头。 */
export function getAdminToken(): string | null {
  return token;
}

/** 当前会话视图。 */
export function getAdminSession(): AdminSessionView {
  return snapshot;
}

/** 保存管理员 token：只写内存变量。只含空白的输入等同清除。 */
export function setAdminToken(value: string): void {
  const trimmed = value.trim();
  token = trimmed.length > 0 ? trimmed : null;
  role = 'admin';
  rejection = null;
  credentialVersion += 1;
  commit();
}

/** 清除 token；reason 记录被拒绝的原因，供输入界面提示。 */
export function clearAdminToken(reason: string | null = null): void {
  token = null;
  role = 'admin';
  rejection = reason;
  credentialVersion += 1;
  commit();
}

/** 收到 403 admin_forbidden 后降级为 ops 只读；重复调用不重复通知。 */
export function demoteToReadOnly(): void {
  if (role === 'ops') return;
  role = 'ops';
  commit();
}

/** 回到模块初态，等价于页面刷新后的状态。测试间隔离用。 */
export function resetAdminSession(): void {
  token = null;
  role = 'admin';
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

function getSnapshot(): AdminSessionView {
  return snapshot;
}

/** 订阅会话视图；凭证或角色变化时组件重新渲染。 */
export function useAdminSession(): AdminSessionView {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
