import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/errors.js';
import {
  matchModelPattern,
  validateCallerInput,
  validateFallbackFamilies,
  validateFallbackPolicyId,
  validateModelPatterns,
} from '../../src/callers/validation.js';
import { callerAuditData } from '../../src/callers/service.js';
import type { CallerRecord } from '../../src/callers/caller-repository.js';

/** 断言抛出的是平台统一校验错误：AppError + code invalid_caller_input + HTTP 400。 */
function expectInvalid(fn: () => unknown): AppError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught, 'expected input validation to throw').toBeInstanceOf(AppError);
  const error = caught as AppError;
  expect(error.code).toBe('invalid_caller_input');
  expect(error.statusCode).toBe(400);
  return error;
}

const CREATE_BASE = {
  callerId: 'new-api-1',
  displayName: 'New API 生产实例',
  owner: 'platform-team',
  rpmLimit: 600,
  maxConcurrency: 30,
} as const;

describe('validateCallerInput（create 模式）', () => {
  it('accepts a full payload and returns every field normalized', () => {
    const validated = validateCallerInput({
      ...CREATE_BASE,
      status: 'disabled',
      allowedCidrs: ['10.0.0.0/8', '192.168.1.1'],
      modelPatterns: ['agy-gemini-*', 'gpt-4o'],
    });
    expect(validated).toEqual({
      callerId: 'new-api-1',
      displayName: 'New API 生产实例',
      owner: 'platform-team',
      status: 'disabled',
      rpmLimit: 600,
      maxConcurrency: 30,
      allowedCidrs: ['10.0.0.0/8', '192.168.1.1'],
      modelPatterns: ['agy-gemini-*', 'gpt-4o'],
      // PAYG 兜底三字段缺省即关闭（默认零付费流量红线，add-payg-fallback-guard design §4.1）。
      fallbackEnabled: false,
      allowedFallbackFamilies: [],
      fallbackPolicyId: null,
    });
  });

  it('defaults status to enabled and allowedCidrs to no restriction', () => {
    const validated = validateCallerInput({ ...CREATE_BASE });
    expect(validated.status).toBe('enabled');
    expect(validated.allowedCidrs).toEqual([]);
    expect(validated.modelPatterns).toEqual([]);
  });

  it('accepts caller_id boundary values from the design regex ^[a-z][a-z0-9-]{2,63}$', () => {
    expect(validateCallerInput({ ...CREATE_BASE, callerId: 'abc' }).callerId).toBe('abc');
    expect(validateCallerInput({ ...CREATE_BASE, callerId: `${'a'.repeat(64)}` }).callerId).toBe('a'.repeat(64));
    expect(validateCallerInput({ ...CREATE_BASE, callerId: 'foo-bar-99' }).callerId).toBe('foo-bar-99');
  });

  it.each([
    ['New-api-1', '大写字母'],
    ['ab', '只有 2 个字符（低于下限 3）'],
    [`${'a'.repeat(65)}`, '超过 64 字符'],
    ['1abc', '数字开头'],
    ['-abc', '连字符开头'],
    ['a_b', '下划线'],
    ['a b', '空格'],
    ['a.b', '点号'],
    ['', '空串'],
  ])('rejects caller_id %j (%s)', (callerId) => {
    expectInvalid(() => validateCallerInput({ ...CREATE_BASE, callerId }));
  });

  it.each([0, -3, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '600', null, 2 ** 31])(
    'rejects rpmLimit %p',
    (rpmLimit) => {
      expectInvalid(() => validateCallerInput({ ...CREATE_BASE, rpmLimit }));
    }
  );

  it('accepts rpmLimit 1 (positive integer lower bound)', () => {
    expect(validateCallerInput({ ...CREATE_BASE, rpmLimit: 1 }).rpmLimit).toBe(1);
  });

  it.each([0, -1, 0.5, '30'])('rejects maxConcurrency %p', (maxConcurrency) => {
    expectInvalid(() => validateCallerInput({ ...CREATE_BASE, maxConcurrency }));
  });

  it.each(['', 42, null])('rejects displayName %p', (displayName) => {
    expectInvalid(() => validateCallerInput({ ...CREATE_BASE, displayName }));
  });

  it.each(['', 7, null])('rejects owner %p', (owner) => {
    expectInvalid(() => validateCallerInput({ ...CREATE_BASE, owner }));
  });

  it.each(['paused', 'ENABLED', null, ''])('rejects status %p', (status) => {
    expectInvalid(() => validateCallerInput({ ...CREATE_BASE, status }));
  });

  it('accepts syntactically valid CIDRs, plain IPv4/IPv6 and an empty list', () => {
    const validated = validateCallerInput({
      ...CREATE_BASE,
      allowedCidrs: ['10.0.0.0/8', '192.168.1.1', '::1', '2001:db8::/32', '0.0.0.0/0'],
    });
    expect(validated.allowedCidrs).toEqual(['10.0.0.0/8', '192.168.1.1', '::1', '2001:db8::/32', '0.0.0.0/0']);
    expect(validateCallerInput({ ...CREATE_BASE, allowedCidrs: [] }).allowedCidrs).toEqual([]);
  });

  it.each([
    ['10.0.0.0/33', 'IPv4 前缀超界'],
    ['2001:db8::/129', 'IPv6 前缀超界'],
    ['10.0.0.0/-1', '负前缀'],
    ['10.0.0.0/abc', '非数字前缀'],
    ['10.0.0.0/8/9', '两段斜杠'],
    ['256.0.0.1', 'IPv4 八位组越界'],
    ['127.1', '省略中间八位组的宽松写法'],
    ['0x7f.0.0.1', '十六进制写法'],
    ['not-an-ip', '纯文本'],
    ['10.0.0.0/8 ', '尾部空格'],
    ['', '空串'],
  ])('rejects allowedCidrs entry %j (%s)', (entry) => {
    expectInvalid(() => validateCallerInput({ ...CREATE_BASE, allowedCidrs: [entry] }));
  });

  it('rejects allowedCidrs that are not string arrays', () => {
    expectInvalid(() => validateCallerInput({ ...CREATE_BASE, allowedCidrs: '10.0.0.0/8' }));
    expectInvalid(() => validateCallerInput({ ...CREATE_BASE, allowedCidrs: [42] }));
    expectInvalid(() => validateCallerInput({ ...CREATE_BASE, allowedCidrs: null }));
  });

  it.each([
    ['hash', 'deadbeef'],
    ['secret', 'sk-seat-plain'],
    ['authorization', 'Bearer x'],
    ['key_hash', 'a'.repeat(64)],
  ])('rejects injected field %s before it can reach audit payloads', (key, value) => {
    expectInvalid(() => validateCallerInput({ ...CREATE_BASE, [key]: value }));
  });

  it('rejects an own __proto__ key constructed via JSON.parse', () => {
    const malicious = JSON.parse('{"__proto__": {"admin": true}}') as Record<string, unknown>;
    expectInvalid(() => validateCallerInput({ ...CREATE_BASE, ...malicious }));
  });

  it.each([null, 'string', 5, []])('rejects non-object input %p', (input) => {
    expectInvalid(() => validateCallerInput(input));
  });
});

describe('validateCallerInput（update 模式）', () => {
  it('accepts a partial patch and only validates provided fields', () => {
    expect(validateCallerInput({ displayName: '改名', rpmLimit: 120 }, 'update')).toEqual({
      displayName: '改名',
      rpmLimit: 120,
    });
    expect(validateCallerInput({ status: 'disabled' }, 'update')).toEqual({ status: 'disabled' });
    expect(
      validateCallerInput({ allowedCidrs: ['10.0.0.0/8'], modelPatterns: ['gpt-4o'] }, 'update')
    ).toEqual({ allowedCidrs: ['10.0.0.0/8'], modelPatterns: ['gpt-4o'] });
  });

  it('rejects an empty patch', () => {
    expectInvalid(() => validateCallerInput({}, 'update'));
  });

  it('rejects caller_id changes (caller_id 创建后不可改)', () => {
    const error = expectInvalid(() => validateCallerInput({ callerId: 'renamed' }, 'update'));
    expect(error.message).toMatch(/caller_id/i);
  });

  it('still validates provided field values', () => {
    expectInvalid(() => validateCallerInput({ rpmLimit: 0 }, 'update'));
    expectInvalid(() => validateCallerInput({ status: 'paused' }, 'update'));
    expectInvalid(() => validateCallerInput({ allowedCidrs: ['bad-entry'] }, 'update'));
    expectInvalid(() => validateCallerInput({ modelPatterns: ['a*b'] }, 'update'));
  });

  it('rejects unknown and injected fields', () => {
    expectInvalid(() => validateCallerInput({ keyHash: 'a'.repeat(64) }, 'update'));
    const malicious = JSON.parse('{"__proto__": {"x": 1}}') as Record<string, unknown>;
    expectInvalid(() => validateCallerInput({ displayName: 'ok', ...malicious }, 'update'));
  });
});

describe('validateCallerInput（PAYG 兜底三字段，add-payg-fallback-guard tasks 3.1）', () => {
  const GRANT_TRIPLE = {
    fallbackEnabled: true,
    allowedFallbackFamilies: ['official-api'],
    fallbackPolicyId: 'pol-team-1',
  } as const;

  it('create defaults the triple to disabled/empty/no policy（默认零付费流量）', () => {
    const validated = validateCallerInput({ ...CREATE_BASE });
    expect(validated.fallbackEnabled).toBe(false);
    expect(validated.allowedFallbackFamilies).toEqual([]);
    expect(validated.fallbackPolicyId).toBeNull();
  });

  it('create accepts an explicit grant triple and keeps it normalized', () => {
    const validated = validateCallerInput({ ...CREATE_BASE, ...GRANT_TRIPLE });
    expect(validated.fallbackEnabled).toBe(true);
    expect(validated.allowedFallbackFamilies).toEqual(['official-api']);
    expect(validated.fallbackPolicyId).toBe('pol-team-1');
  });

  it('create rejects fallbackEnabled=true without a non-empty family list or a policy', () => {
    expectInvalid(() => validateCallerInput({ ...CREATE_BASE, fallbackEnabled: true }));
    expectInvalid(() =>
      validateCallerInput({ ...CREATE_BASE, fallbackEnabled: true, allowedFallbackFamilies: ['official-api'] })
    );
    expectInvalid(() =>
      validateCallerInput({ ...CREATE_BASE, fallbackEnabled: true, fallbackPolicyId: 'pol-team-1' })
    );
    expectInvalid(() =>
      validateCallerInput({
        ...CREATE_BASE,
        fallbackEnabled: true,
        allowedFallbackFamilies: [],
        fallbackPolicyId: 'pol-team-1',
      })
    );
  });

  it('create allows pre-provisioning families/policy while fallback stays disabled', () => {
    const validated = validateCallerInput({
      ...CREATE_BASE,
      fallbackEnabled: false,
      allowedFallbackFamilies: ['official-api'],
      fallbackPolicyId: 'pol-team-1',
    });
    expect(validated.fallbackEnabled).toBe(false);
    expect(validated.allowedFallbackFamilies).toEqual(['official-api']);
    expect(validated.fallbackPolicyId).toBe('pol-team-1');
  });

  it('create accepts an explicit null policy id (未绑定)', () => {
    expect(validateCallerInput({ ...CREATE_BASE, fallbackPolicyId: null }).fallbackPolicyId).toBeNull();
  });

  it.each([
    'employee-bill', // 未知家族（FALLBACK_FAMILY_VALUES 只有 official-api）
    'official api', // 空格
    'OFFICIAL-API', // 大小写敏感
    'official-api ', // 尾部空格
    '',
    42,
    null,
  ])('rejects family entry %j', (family) => {
    expectInvalid(() => validateCallerInput({ ...CREATE_BASE, allowedFallbackFamilies: [family] }));
  });

  it('rejects a non-array families payload', () => {
    expectInvalid(() => validateCallerInput({ ...CREATE_BASE, allowedFallbackFamilies: 'official-api' }));
    expectInvalid(() => validateCallerInput({ ...CREATE_BASE, allowedFallbackFamilies: {} }));
  });

  it('rejects duplicate families', () => {
    expectInvalid(() =>
      validateCallerInput({ ...CREATE_BASE, allowedFallbackFamilies: ['official-api', 'official-api'] })
    );
  });

  it('accepts policy ids across the ^pol-[a-z0-9-]{1,60}$ boundary', () => {
    expect(validateCallerInput({ ...CREATE_BASE, fallbackPolicyId: 'pol-a' }).fallbackPolicyId).toBe('pol-a');
    expect(validateCallerInput({ ...CREATE_BASE, fallbackPolicyId: `pol-${'a'.repeat(60)}` }).fallbackPolicyId).toBe(
      `pol-${'a'.repeat(60)}`
    );
    expect(validateCallerInput({ ...CREATE_BASE, fallbackPolicyId: 'pol-team-01-x' }).fallbackPolicyId).toBe(
      'pol-team-01-x'
    );
  });

  it.each([
    'policy-team', // 前缀不是 pol-
    'pol', // 缺连字符
    'POL-team', // 大写
    'pol_team', // 下划线
    'pol-', // pol- 后为空（{1,60} 下限）
    `pol-${'a'.repeat(61)}`, // 超过 60 字符上限
    'pol-team extra', // 空格
    '', // 空串
    42, // 非字符串
  ])('rejects malformed fallbackPolicyId %j', (policyId) => {
    expectInvalid(() => validateCallerInput({ ...CREATE_BASE, fallbackPolicyId: policyId }));
  });

  it('update accepts the triple partially and allows explicit clearing while disabled', () => {
    expect(
      validateCallerInput({ fallbackEnabled: false, allowedFallbackFamilies: [], fallbackPolicyId: null }, 'update')
    ).toEqual({ fallbackEnabled: false, allowedFallbackFamilies: [], fallbackPolicyId: null });
    expect(validateCallerInput({ fallbackPolicyId: 'pol-next-1' }, 'update')).toEqual({
      fallbackPolicyId: 'pol-next-1',
    });
    expect(validateCallerInput({ allowedFallbackFamilies: ['official-api'] }, 'update')).toEqual({
      allowedFallbackFamilies: ['official-api'],
    });
  });

  it('update accepts enabling fallback only with the complete triple in the same patch', () => {
    expect(
      validateCallerInput(
        { fallbackEnabled: true, allowedFallbackFamilies: ['official-api'], fallbackPolicyId: 'pol-team-1' },
        'update'
      )
    ).toEqual({ ...GRANT_TRIPLE });
  });

  it('update rejects fallbackEnabled=true when families or policy are absent from the patch', () => {
    expectInvalid(() => validateCallerInput({ fallbackEnabled: true }, 'update'));
    expectInvalid(() => validateCallerInput({ fallbackEnabled: true, allowedFallbackFamilies: ['official-api'] }, 'update'));
    expectInvalid(() => validateCallerInput({ fallbackEnabled: true, fallbackPolicyId: 'pol-team-1' }, 'update'));
    expectInvalid(() =>
      validateCallerInput(
        { fallbackEnabled: true, allowedFallbackFamilies: [], fallbackPolicyId: 'pol-team-1' },
        'update'
      )
    );
  });

  it('update still validates family entries and policy id shapes', () => {
    expectInvalid(() => validateCallerInput({ allowedFallbackFamilies: ['employee-bill'] }, 'update'));
    expectInvalid(() => validateCallerInput({ allowedFallbackFamilies: ['official-api', 'official-api'] }, 'update'));
    expectInvalid(() => validateCallerInput({ fallbackPolicyId: 'policy-team' }, 'update'));
    expectInvalid(() => validateCallerInput({ fallbackEnabled: 'yes' }, 'update'));
  });
});

describe('validateFallbackFamilies / validateFallbackPolicyId（独立助手）', () => {
  it('keeps the validated family list and rejects unknown or duplicate entries', () => {
    expect(validateFallbackFamilies(['official-api'])).toEqual(['official-api']);
    expect(validateFallbackFamilies([])).toEqual([]);
    expectInvalid(() => validateFallbackFamilies(['channel2']));
    expectInvalid(() => validateFallbackFamilies(['official-api', 'official-api']));
    expectInvalid(() => validateFallbackFamilies('official-api'));
  });

  it('passes explicit null through and enforces the policy id shape', () => {
    expect(validateFallbackPolicyId(null)).toBeNull();
    expect(validateFallbackPolicyId('pol-abc-123')).toBe('pol-abc-123');
    expectInvalid(() => validateFallbackPolicyId('pol-'));
    expectInvalid(() => validateFallbackPolicyId(undefined));
    expectInvalid(() => validateFallbackPolicyId(''));
  });
});

describe('validateModelPatterns', () => {
  it('accepts exact names and trailing-star prefixes and returns the list', () => {
    expect(validateModelPatterns(['glm-5', 'glm-5*', 'gpt-4o'])).toEqual(['glm-5', 'glm-5*', 'gpt-4o']);
  });

  it('rejects patterns that are not exact names or trailing-star prefixes', () => {
    expectInvalid(() => validateModelPatterns('*')); // 全允许语义被禁止：空列表已表示全拒
    expectInvalid(() => validateModelPatterns(''));
    expectInvalid(() => validateModelPatterns('a*b')); // 中间通配
    expectInvalid(() => validateModelPatterns('a**'));
    expectInvalid(() => validateModelPatterns('*a'));
    expectInvalid(() => validateModelPatterns(42));
    expectInvalid(() => validateModelPatterns([42]));
    expectInvalid(() => validateModelPatterns(['ok', '']));
  });

  it('rejects duplicate patterns (caller_models 联合主键)', () => {
    expectInvalid(() => validateModelPatterns(['gpt-4o', 'gpt-4o']));
  });

  it('rejects a non-array payload', () => {
    expectInvalid(() => validateModelPatterns('gpt-4o'));
    expectInvalid(() => validateModelPatterns(null));
  });
});

describe('matchModelPattern', () => {
  it('matches exact model names', () => {
    expect(matchModelPattern('gpt-4o', ['gpt-4o'])).toBe(true);
    expect(matchModelPattern('gpt-4o-2026', ['gpt-4o'])).toBe(false);
    expect(matchModelPattern('gpt-4o', ['glm-5', 'gpt-4o'])).toBe(true);
  });

  it('matches trailing-star patterns by prefix', () => {
    expect(matchModelPattern('foo-bar', ['foo-*'])).toBe(true);
    expect(matchModelPattern('foo-', ['foo-*'])).toBe(true);
    expect(matchModelPattern('foo', ['foo-*'])).toBe(false);
    expect(matchModelPattern('foobar', ['foo*'])).toBe(true);
    expect(matchModelPattern('agy-gemini-4-carbon', ['agy-gemini-*'])).toBe(true);
    expect(matchModelPattern('agy-gemini-4-carbon', ['ge-assistant-*'])).toBe(false);
  });

  it('denies everything for an empty pattern list（空列表 = 全部拒绝，不是全部允许）', () => {
    expect(matchModelPattern('gpt-4o', [])).toBe(false);
    expect(matchModelPattern('agy-gemini-4-carbon', [])).toBe(false);
  });

  it('is case sensitive and rejects empty model names', () => {
    expect(matchModelPattern('GPT-4O', ['gpt-4o'])).toBe(false);
    expect(matchModelPattern('', ['gpt-4o', 'gpt-*'])).toBe(false);
  });

  it('never matches through a bare * pattern even if one is stored', () => {
    expect(matchModelPattern('anything', ['*'])).toBe(false);
    expect(matchModelPattern('gpt-4o', ['*', 'gpt-4o'])).toBe(true);
  });

  it('returns false for malformed inputs instead of throwing', () => {
    expect(matchModelPattern('gpt-4o', null as unknown as string[])).toBe(false);
    expect(matchModelPattern('gpt-4o', undefined as unknown as string[])).toBe(false);
    expect(matchModelPattern(undefined as unknown as string, ['gpt-4o'])).toBe(false);
  });
});

describe('callerAuditData（审计字段白名单）', () => {
  const record = {
    callerId: 'audit-caller',
    displayName: '审计接入方',
    owner: 'platform-team',
    status: 'enabled',
    rpmLimit: 600,
    maxConcurrency: 30,
    allowedCidrs: ['10.0.0.0/8'],
    createdAt: new Date('2026-12-22T00:00:00Z'),
    updatedAt: new Date('2026-12-22T00:00:00Z'),
  } as unknown as CallerRecord;

  it('keeps exactly the whitelisted caller fields plus the pattern list', () => {
    const data = callerAuditData(record, ['glm-5*']);
    expect(Object.keys(data).sort()).toEqual(
      ['allowedCidrs', 'callerId', 'displayName', 'maxConcurrency', 'modelPatterns', 'owner', 'rpmLimit', 'status'].sort()
    );
    expect(data.modelPatterns).toEqual(['glm-5*']);
  });

  it('omits the pattern list when no pattern change is audited', () => {
    expect(Object.keys(callerAuditData(record))).not.toContain('modelPatterns');
  });

  it('never leaks secret, hash, authorization or prototype keys even when the record was poisoned', () => {
    // JSON.parse 构造自有 __proto__ 属性，绕开普通对象字面量会把 __proto__ 落到原型上的行为。
    const poisoned = JSON.parse(
      '{"callerId":"x","displayName":"y","secret":"sk-seat-plain","hash":"aaaaaaaa","keyHash":"bbbbbbbb","authorization":"Bearer x","__proto__":{"polluted":true}}'
    ) as Partial<CallerRecord>;

    const data = callerAuditData(poisoned);
    const serialized = JSON.stringify(data).toLowerCase();
    for (const forbidden of ['secret', 'hash', 'authorization', '__proto__', 'sk-seat-plain']) {
      expect(serialized).not.toContain(forbidden);
    }
    expect(Object.keys(data).sort()).toEqual(['callerId', 'displayName'].sort());
  });

  it('carries the payg fallback grant triple into the snapshot when present', () => {
    // 快照白名单显式登记三字段（service.ts CALLER_AUDIT_FIELDS），授权变更可审计追溯；
    // 三字段均为布尔/字符串/字符串数组，无任何密钥语义。
    const granted = {
      ...record,
      fallbackEnabled: true,
      allowedFallbackFamilies: ['official-api'],
      fallbackPolicyId: 'pol-team-1',
    } as unknown as CallerRecord;
    const data = callerAuditData(granted);
    expect(data.fallbackEnabled).toBe(true);
    expect(data.allowedFallbackFamilies).toEqual(['official-api']);
    expect(data.fallbackPolicyId).toBe('pol-team-1');
  });
});
