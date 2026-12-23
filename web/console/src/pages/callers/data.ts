import {
  AdminApiError,
  registerMock,
  type CallersActions,
  type CallersPageData,
  type CallerInput,
  type CallerKeyRecord,
  type CallerRecord,
  type IssuedKey,
  type IssueKeyInput,
} from '../../api/index.js';

/**
 * 接入方与 APIKey 页的 mock 数据与写操作（task 2.1，2.2 起实现 CallersActions）。
 *
 * mock 模式下增改、启停、轮换直接作用在本模块的内存 store。
 * 明文 key 只在签发函数的返回值里出现一次，store 只存前缀展示值
 * （对应真实实现「数据库只存哈希」），页面一次性区域关闭后明文不可再得。
 *
 * 失败语义与真实管理 API 对齐：重复 caller_id 抛 409 caller_conflict，
 * 未知接入方抛 404 caller_not_found，吊销非有效 key 抛 404 key_not_found。
 * 页面用同一套错误码文案提示，所以 mock 演示出的报错与 live 一致。
 */

const INITIAL_CALLERS: CallerRecord[] = [
  {
    callerId: 'caller-jiujiang',
    displayName: '九江生产',
    owner: '平台组',
    instanceUrl: 'https://newapi-jj.corp.example',
    keys: [
      { keyId: 'key-01', prefix: 'sk-seat-…9f2a', status: 'pending-revoke', createdAt: '12-18 10:00', lastUsed: '刚刚', expiresAt: null },
      { keyId: 'key-02', prefix: 'sk-seat-…b71c', status: 'active', createdAt: '12-22 10:30', lastUsed: '刚刚', expiresAt: null },
    ],
    allowedModels: ['agy-gemini-*', 'ge-assistant-*'],
    rpm: 600,
    concurrency: 40,
    allowedCidrs: [],
    todayRequests: 842,
    rejected429: 0,
    rejected401: 0,
    lastUsed: '刚刚',
    enabled: true,
  },
  {
    callerId: 'caller-research',
    displayName: '研发测试',
    owner: '测试组',
    instanceUrl: 'https://newapi-lab.corp.example',
    keys: [
      { keyId: 'key-11', prefix: 'sk-seat-…c71d', status: 'active', createdAt: '12-19 09:00', lastUsed: '2 分钟前', expiresAt: null },
    ],
    allowedModels: ['agy-gemini-hydrogen', 'ge-assistant-*'],
    rpm: 120,
    concurrency: 8,
    allowedCidrs: [],
    todayRequests: 301,
    rejected429: 0,
    rejected401: 0,
    lastUsed: '2 分钟前',
    enabled: true,
  },
  {
    callerId: 'caller-archive',
    displayName: '历史环境',
    owner: '测试组',
    instanceUrl: 'https://newapi-old.corp.example',
    keys: [
      { keyId: 'key-21', prefix: 'sk-seat-…04b8', status: 'active', createdAt: '12-01 14:00', lastUsed: '1 小时前', expiresAt: null },
    ],
    allowedModels: ['ge-assistant-*'],
    rpm: 60,
    concurrency: 4,
    allowedCidrs: ['10.20.0.0/16'],
    todayRequests: 40,
    rejected429: 0,
    rejected401: 12,
    lastUsed: '1 小时前',
    enabled: true,
  },
];

let store: CallerRecord[] = [];
let keySeq = 100;

function cloneCaller(c: CallerRecord): CallerRecord {
  return { ...c, keys: c.keys.map((k) => ({ ...k })), allowedModels: [...c.allowedModels], allowedCidrs: [...c.allowedCidrs] };
}

/** 回到初始 fixtures。测试间隔离用。 */
export function resetMockStore(): void {
  store = INITIAL_CALLERS.map(cloneCaller);
  keySeq = 100;
}

resetMockStore();

/** 生成一次性明文 key；store 只记录前缀。 */
function mintKey(expiresAt: string | null): { issued: IssuedKey; record: CallerKeyRecord } {
  keySeq += 1;
  const tail = (keySeq * 7919).toString(16).slice(-4).padStart(4, '8');
  const secret = `sk-seat-mock-${keySeq}-${tail}`;
  return {
    issued: { keyId: `key-${keySeq}`, prefix: `sk-seat-…${tail}`, secret, expiresAt },
    record: {
      keyId: `key-${keySeq}`,
      prefix: `sk-seat-…${tail}`,
      status: 'active',
      createdAt: '刚刚',
      lastUsed: '从未',
      expiresAt,
    },
  };
}

function findCaller(callerId: string): CallerRecord {
  const caller = store.find((c) => c.callerId === callerId);
  if (!caller) throw new AdminApiError(404, 'caller_not_found', 'req_mock', `caller '${callerId}' does not exist`);
  return caller;
}

/** 登记新接入方并生成第一把 key；返回一次性明文。 */
export function mockCreateCaller(callerId: string, input: CallerInput, key: IssueKeyInput): IssuedKey {
  if (store.some((c) => c.callerId === callerId)) {
    throw new AdminApiError(409, 'caller_conflict', 'req_mock', `caller_id '${callerId}' already exists`);
  }
  const { issued, record } = mintKey(key.expiresAt ?? null);
  store = [
    {
      callerId,
      displayName: input.displayName,
      owner: input.owner,
      keys: [record],
      allowedModels: [...input.modelPatterns],
      rpm: input.rpmLimit,
      concurrency: input.maxConcurrency,
      allowedCidrs: [...input.allowedCidrs],
      todayRequests: 0,
      rejected429: 0,
      rejected401: 0,
      lastUsed: '从未',
      enabled: true,
    },
    ...store,
  ];
  return issued;
}

/** 为既有接入方签发新 key。mock 里把此前有效的 key 标为待吊销，演示轮换窗口。 */
function mockIssueKey(callerId: string, key: IssueKeyInput): IssuedKey {
  const caller = findCaller(callerId);
  for (const existing of caller.keys) {
    if (existing.status === 'active') existing.status = 'pending-revoke';
  }
  const { issued, record } = mintKey(key.expiresAt ?? null);
  caller.keys = [...caller.keys, record];
  return issued;
}

/** 接入方页的 mock 写操作。 */
export const mockCallersActions: CallersActions = {
  createCaller: async (callerId, input, key) => mockCreateCaller(callerId, input, key),

  updateCaller: async (callerId, input) => {
    const caller = findCaller(callerId);
    caller.displayName = input.displayName;
    caller.owner = input.owner;
    caller.allowedModels = [...input.modelPatterns];
    caller.rpm = input.rpmLimit;
    caller.concurrency = input.maxConcurrency;
    caller.allowedCidrs = [...input.allowedCidrs];
  },

  setCallerEnabled: async (callerId, enabled) => {
    findCaller(callerId).enabled = enabled;
  },

  issueKey: async (callerId, key) => mockIssueKey(callerId, key),

  revokeKey: async (callerId, keyId) => {
    const key = findCaller(callerId).keys.find((k) => k.keyId === keyId);
    // 与真实管理 API 一致：只有有效（含轮换窗口内待吊销）的 key 可吊销
    if (!key || key.status === 'revoked') {
      throw new AdminApiError(404, 'key_not_found', 'req_mock', `no active key '${keyId}' for caller '${callerId}'`);
    }
    key.status = 'revoked';
  },
};

function snapshot(): CallersPageData {
  const activeKeys = store.reduce(
    (n, c) => n + c.keys.filter((k) => k.status !== 'revoked').length,
    0,
  );
  return {
    stats: {
      instances: store.length,
      activeKeys,
      todayRequests: store.reduce((n, c) => n + (c.todayRequests ?? 0), 0),
      rejected: store.reduce((n, c) => n + (c.rejected429 ?? 0) + (c.rejected401 ?? 0), 0),
    },
    callers: store.map(cloneCaller),
  };
}

registerMock('callers', async () => snapshot());
