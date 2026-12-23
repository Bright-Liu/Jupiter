import { describe, expect, it } from 'vitest';

import { findMatchedModelPattern, matchModelPattern } from '@jupiter/admission';

/**
 * 模型授权匹配（自 seat-router test/unit/caller-validation.test.ts 的
 * matchModelPattern 用例迁入，import 改共享包路径）。
 */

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

describe('findMatchedModelPattern（matchModelPattern 的底层实现）', () => {
  it('returns the matched pattern itself, first hit wins', () => {
    expect(findMatchedModelPattern('agy-gemini-4-carbon', ['ge-assistant-*', 'agy-gemini-*'])).toBe('agy-gemini-*');
    expect(findMatchedModelPattern('gpt-4o', ['glm-5', 'gpt-4o'])).toBe('gpt-4o');
  });

  it('returns undefined when nothing matches（含空列表全拒）', () => {
    expect(findMatchedModelPattern('gpt-4o', [])).toBeUndefined();
    expect(findMatchedModelPattern('gpt-4o', ['glm-5*'])).toBeUndefined();
  });
});
