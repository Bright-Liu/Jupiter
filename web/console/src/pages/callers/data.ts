import type { CallersPageData, CallerRecord, CallerKeyRecord } from '../../api/index.js';
import { registerMock } from '../../api/index.js';

/**
 * 接入方与 APIKey 页 mock 数据与内存操作（task 2.1）。
 *
 * mock 模式下增改、启停、轮换直接作用在本模块内存 store；
 * 明文 key 只在创建/轮换函数返回值中出现一次，store 只存前缀展示值
 * （对应真实实现「数据库只存哈希」），页面一次性区域关闭后明文不可再得。
 */

const INITIAL_CALLERS: CallerRecord[] = [
  {
    callerId: 'caller-jiujiang',
    instanceName: '九江生产',
    instanceUrl: 'https://newapi-jj.corp.example',
    keys: [
      { keyId: 'key-01', prefix: 'sk-seat-…9f2a', status: 'pending-revoke', createdBy: 'admin', createdAt: '12-18 10:00', lastUsed: '刚刚' },
      { keyId: 'key-02', prefix: 'sk-seat-…b71c', status: 'active', createdBy: 'admin', createdAt: '12-22 10:30', lastUsed: '刚刚' },
    ],
    allowedModels: ['agy-gemini-*', 'ge-assistant-*'],
    rpm: 600,
    concurrency: 40,
    todayRequests: 842,
    rejected429: 0,
    rejected401: 0,
    lastUsed: '刚刚',
    enabled: true,
  },
  {
    callerId: 'caller-research',
    instanceName: '研发测试',
    instanceUrl: 'https://newapi-lab.corp.example',
    keys: [{ keyId: 'key-11', prefix: 'sk-seat-…c71d', status: 'active', createdBy: 'admin', createdAt: '12-19 09:00', lastUsed: '2 分钟前' }],
    allowedModels: ['agy-gemini-hydrogen', 'ge-assistant-*'],
    rpm: 120,
    concurrency: 8,
    todayRequests: 301,
    rejected429: 0,
    rejected401: 0,
    lastUsed: '2 分钟前',
    enabled: true,
  },
  {
    callerId: 'caller-archive',
    instanceName: '历史环境',
    instanceUrl: 'https://newapi-old.corp.example',
    keys: [{ keyId: 'key-21', prefix: 'sk-seat-…04b8', status: 'active', createdBy: 'admin', createdAt: '12-01 14:00', lastUsed: '1 小时前' }],
    allowedModels: ['ge-assistant-*'],
    rpm: 60,
    concurrency: 4,
    todayRequests: 40,
    rejected429: 0,
    rejected401: 12,
    lastUsed: '1 小时前',
    enabled: true,
  },
];

let store: CallerRecord[] = INITIAL_CALLERS.map((c) => ({ ...c, keys: c.keys.map((k) => ({ ...k })) }));
let keySeq = 100;

/** 生成一次性明文 key；store 只记录前缀（尾 4 位）。 */
function mintKey(): { plaintext: string; record: CallerKeyRecord } {
  keySeq += 1;
  const tail = (keySeq * 7919).toString(16).slice(-4).padStart(4, '8');
  const plaintext = `sk-seat-mock-${keySeq}-${tail}`;
  return {
    plaintext,
    record: {
      keyId: `key-${keySeq}`,
      prefix: `sk-seat-…${tail}`,
      status: 'active',
      createdBy: 'admin',
      createdAt: '刚刚',
      lastUsed: '从未使用',
    },
  };
}

/** 登记新接入方并生成第一把 key；返回一次性明文。 */
export function mockCreateCaller(input: {
  callerId: string;
  instanceName: string;
  instanceUrl: string;
  allowedModels: string[];
  rpm: number;
  concurrency: number;
  ipAllowlist?: string;
}): string {
  const { plaintext, record } = mintKey();
  store = [
    {
      callerId: input.callerId,
      instanceName: input.instanceName,
      instanceUrl: input.instanceUrl,
      keys: [record],
      allowedModels: input.allowedModels,
      rpm: input.rpm,
      concurrency: input.concurrency,
      ipAllowlist: input.ipAllowlist,
      todayRequests: 0,
      rejected429: 0,
      rejected401: 0,
      lastUsed: '从未使用',
      enabled: true,
    },
    ...store,
  ];
  return plaintext;
}

/** 为既有接入方轮换：生成第二把 key（不停服），返回一次性明文。 */
export function mockRotateKey(callerId: string): string {
  const caller = store.find((c) => c.callerId === callerId);
  if (!caller) throw new Error(`未知接入方：${callerId}`);
  const oldActive = caller.keys.find((k) => k.status === 'active');
  if (oldActive) oldActive.status = 'pending-revoke';
  const { plaintext, record } = mintKey();
  caller.keys = [...caller.keys, record];
  return plaintext;
}

/** 编辑接入方基础信息与限额。 */
export function mockUpdateCaller(
  callerId: string,
  patch: Partial<Pick<CallerRecord, 'instanceName' | 'instanceUrl' | 'allowedModels' | 'rpm' | 'concurrency' | 'ipAllowlist'>>,
): void {
  const caller = store.find((c) => c.callerId === callerId);
  if (!caller) throw new Error(`未知接入方：${callerId}`);
  Object.assign(caller, patch);
}

/** 启停接入方。 */
export function mockSetCallerEnabled(callerId: string, enabled: boolean): void {
  const caller = store.find((c) => c.callerId === callerId);
  if (!caller) throw new Error(`未知接入方：${callerId}`);
  caller.enabled = enabled;
}

/** 吊销指定 key。 */
export function mockRevokeKey(callerId: string, keyId: string): void {
  const caller = store.find((c) => c.callerId === callerId);
  const key = caller?.keys.find((k) => k.keyId === keyId);
  if (!key) throw new Error(`未知 key：${callerId}/${keyId}`);
  key.status = 'revoked';
}

function snapshot(): CallersPageData {
  const activeKeys = store.reduce(
    (n, c) => n + c.keys.filter((k) => k.status !== 'revoked').length,
    0,
  );
  return {
    stats: {
      instances: store.length,
      activeKeys,
      todayRequests: store.reduce((n, c) => n + c.todayRequests, 0),
      rejected: store.reduce((n, c) => n + c.rejected429 + c.rejected401, 0),
    },
    callers: store.map((c) => ({ ...c, keys: c.keys.map((k) => ({ ...k })) })),
  };
}

registerMock('callers', async () => snapshot());
