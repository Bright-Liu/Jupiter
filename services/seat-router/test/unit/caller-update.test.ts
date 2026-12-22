import { describe, expect, it } from 'vitest';
import { callerPatchAssignments, type CallerPatch } from '../../src/callers/caller-repository.js';

describe('callerPatchAssignments (update 字段白名单)', () => {
  it('accepts whitelisted fields and maps them to snake_case columns in order', () => {
    const patch: CallerPatch = { displayName: '新名字', status: 'disabled', rpmLimit: 300 };
    expect(callerPatchAssignments(patch)).toEqual([
      ['display_name', '新名字'],
      ['status', 'disabled'],
      ['rpm_limit', 300],
    ]);
  });

  it('supports every whitelisted field', () => {
    const patch: CallerPatch = {
      displayName: 'd',
      owner: 'o',
      status: 'enabled',
      rpmLimit: 1,
      maxConcurrency: 2,
      allowedCidrs: ['10.0.0.0/8'],
    };
    const assignments = callerPatchAssignments(patch);
    expect(assignments.map(([column]) => column)).toEqual([
      'display_name',
      'owner',
      'status',
      'rpm_limit',
      'max_concurrency',
      'allowed_cidrs',
    ]);
  });

  it('rejects patches with non-whitelisted fields', () => {
    expect(() => callerPatchAssignments({ callerId: 'x' } as unknown as CallerPatch)).toThrow(/whitelisted/i);
    expect(() => callerPatchAssignments({ keyHash: 'x'.repeat(64) } as unknown as CallerPatch)).toThrow(/whitelisted/i);
    // JSON.parse 构造出自有 __proto__ 属性，验证白名单只看自有键、不受原型影响。
    const malicious = JSON.parse('{"__proto__": {"dangerous": true}}') as CallerPatch;
    expect(() => callerPatchAssignments(malicious)).toThrow(/whitelisted/i);
  });

  it('rejects empty patches', () => {
    expect(() => callerPatchAssignments({})).toThrow(/at least one/i);
  });
});
