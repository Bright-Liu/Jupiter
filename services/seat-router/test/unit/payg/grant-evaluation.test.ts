import { describe, expect, it } from 'vitest';
import {
  evaluateFallbackGrant,
  PAYG_DECLINE_REASONS,
  type FallbackGrantInput,
} from '../../../src/payg/grant-evaluation.js';

/**
 * evaluateFallbackGrant 六维组合表（add-payg-fallback-guard tasks 3.4，design §4.1）。
 *
 * 六维：全局开关（settings）/ caller 开关 / 家族 / policy 绑定与存在 / policy 启用 /
 * 模型 + 触发类别。基线是「全维度满足」的唯一放行组合，逐维破坏断言对应拒绝原因；
 * 验收 #26（三族设计 §11.2）的参数化用例在文件尾部：默认配置与仅全局开两种状态下，
 * 池耗尽/429/403/超时四种触发类别全部拒绝。
 */

/** 全局开：payg_settings 行存在且 enabled=true。 */
const ENABLED_SETTINGS = { enabled: true } as const;
/** caller 显式授权三元组齐备。 */
const GRANTED_CALLER = {
  fallbackEnabled: true,
  allowedFallbackFamilies: ['official-api'],
  fallbackPolicyId: 'pol-team-1',
} as const;
/** 启用中的 policy：403 不在默认触发类别里（design §5.1）。 */
const ENABLED_POLICY = {
  enabled: true,
  allowedModels: ['agy-gemini-*'],
  triggerClasses: ['pool_exhausted', 'upstream_429', 'upstream_timeout'],
} as const;

/** 唯一放行基线：全维度满足。 */
const BASE: FallbackGrantInput = {
  settings: ENABLED_SETTINGS,
  caller: GRANTED_CALLER,
  policy: ENABLED_POLICY,
  model: 'agy-gemini-4-carbon',
  triggerClass: 'pool_exhausted',
};

/** caller 三字段的库层默认值（callers 表 DEFAULT false/'{}'/NULL）。 */
const DEFAULT_CALLER = {
  fallbackEnabled: false,
  allowedFallbackFamilies: [],
  fallbackPolicyId: null,
} as const;

describe('evaluateFallbackGrant（三重授权判定）', () => {
  it('allows exactly when every dimension aligns', () => {
    expect(evaluateFallbackGrant(BASE)).toEqual({ allowed: true });
  });

  it('declines with global_off when the settings row is missing or disabled', () => {
    // 行缺失（null）与 enabled=false 同判 global_off（词表裁量见 grant-evaluation.ts 文件头）。
    expect(evaluateFallbackGrant({ ...BASE, settings: null })).toEqual({ allowed: false, reason: 'global_off' });
    expect(evaluateFallbackGrant({ ...BASE, settings: { enabled: false } })).toEqual({
      allowed: false,
      reason: 'global_off',
    });
  });

  it('declines with caller_off when the caller grant switch is off', () => {
    expect(evaluateFallbackGrant({ ...BASE, caller: { ...GRANTED_CALLER, fallbackEnabled: false } })).toEqual({
      allowed: false,
      reason: 'caller_off',
    });
  });

  it.each([
    ['empty family list', []],
    ['unknown family', ['employee-bill']],
    ['other family only', ['channel2-usage']],
  ])('declines with family_denied for %s', (_label, families) => {
    expect(evaluateFallbackGrant({ ...BASE, caller: { ...GRANTED_CALLER, allowedFallbackFamilies: families } })).toEqual(
      { allowed: false, reason: 'family_denied' }
    );
  });

  it('declines with policy_missing for a null binding, empty binding or absent policy row', () => {
    expect(evaluateFallbackGrant({ ...BASE, caller: { ...GRANTED_CALLER, fallbackPolicyId: null } })).toEqual({
      allowed: false,
      reason: 'policy_missing',
    });
    expect(evaluateFallbackGrant({ ...BASE, caller: { ...GRANTED_CALLER, fallbackPolicyId: '' } })).toEqual({
      allowed: false,
      reason: 'policy_missing',
    });
    expect(evaluateFallbackGrant({ ...BASE, policy: null })).toEqual({ allowed: false, reason: 'policy_missing' });
  });

  it('declines with policy_disabled for a stopped policy（停用不物理删）', () => {
    expect(evaluateFallbackGrant({ ...BASE, policy: { ...ENABLED_POLICY, enabled: false } })).toEqual({
      allowed: false,
      reason: 'policy_disabled',
    });
  });

  it.each([
    ['model outside every pattern', 'gpt-4o'],
    ['prefix that does not match', 'agy-gpt-4'],
    ['empty model name', ''],
  ])('declines with model_denied for %s', (_label, model) => {
    expect(evaluateFallbackGrant({ ...BASE, model })).toEqual({ allowed: false, reason: 'model_denied' });
  });

  it('declines with model_denied when allowedModels is empty（空列表=拒绝全部，不是全部允许）', () => {
    expect(evaluateFallbackGrant({ ...BASE, policy: { ...ENABLED_POLICY, allowedModels: [] } })).toEqual({
      allowed: false,
      reason: 'model_denied',
    });
  });

  it('declines with model_denied even if a bare * pattern leaked into the policy', () => {
    expect(
      evaluateFallbackGrant({ ...BASE, policy: { ...ENABLED_POLICY, allowedModels: ['*'] } })
    ).toEqual({ allowed: false, reason: 'model_denied' });
  });

  it('declines with trigger_excluded when the failure class is not in policy.triggerClasses', () => {
    expect(evaluateFallbackGrant({ ...BASE, triggerClass: 'upstream_403' })).toEqual({
      allowed: false,
      reason: 'trigger_excluded',
    });
    expect(
      evaluateFallbackGrant({
        ...BASE,
        policy: { ...ENABLED_POLICY, triggerClasses: ['pool_exhausted'] },
        triggerClass: 'upstream_429',
      })
    ).toEqual({ allowed: false, reason: 'trigger_excluded' });
  });

  it('never emits disabled from this function：该词保留给环境总闸（装配期判定）', () => {
    // settings 的所有失败形态都归并 global_off；disabled 由编排器对 PAYG_FALLBACK_ENABLED 判定。
    for (const settings of [null, { enabled: false }, { enabled: true }] as const) {
      const result = evaluateFallbackGrant({ ...BASE, settings });
      if (!result.allowed) expect(result.reason).not.toBe('disabled');
    }
  });

  it('keeps every produced reason inside the bounded vocabulary', () => {
    const inputs: FallbackGrantInput[] = [
      { ...BASE, settings: null },
      { ...BASE, caller: DEFAULT_CALLER },
      { ...BASE, caller: { ...GRANTED_CALLER, allowedFallbackFamilies: [] } },
      { ...BASE, policy: null },
      { ...BASE, policy: { ...ENABLED_POLICY, enabled: false } },
      { ...BASE, model: 'unknown-model' },
      { ...BASE, triggerClass: 'upstream_403' },
      BASE,
    ];
    for (const input of inputs) {
      const result = evaluateFallbackGrant(input);
      if (!result.allowed) {
        expect(PAYG_DECLINE_REASONS).toContain(result.reason);
      }
    }
  });
});

describe('验收 #26：池耗尽/429/403/超时默认均不切换（参数化）', () => {
  const TRIGGER_CLASSES = ['pool_exhausted', 'upstream_429', 'upstream_403', 'upstream_timeout'] as const;

  it.each(TRIGGER_CLASSES)('default configuration (no settings row, default caller) declines %s', (triggerClass) => {
    // 默认零付费流量的代码缺省态：无 settings 行 + caller 全默认值 + 无 policy。
    const result = evaluateFallbackGrant({
      settings: null,
      caller: DEFAULT_CALLER,
      policy: null,
      model: 'agy-gemini-4-carbon',
      triggerClass,
    });
    expect(result).toEqual({ allowed: false, reason: 'global_off' });
  });

  it.each(TRIGGER_CLASSES)('global switch on alone still declines %s（双闸缺一不可）', (triggerClass) => {
    // 仅全局开：caller 未显式授权，第二重授权缺失，同样拒绝。
    const result = evaluateFallbackGrant({
      settings: ENABLED_SETTINGS,
      caller: DEFAULT_CALLER,
      policy: null,
      model: 'agy-gemini-4-carbon',
      triggerClass,
    });
    expect(result).toEqual({ allowed: false, reason: 'caller_off' });
  });

  it('declines upstream_403 by default trigger exclusion even with policy enabled and model matched', () => {
    // 403 默认排除：全链路其余维度全部满足，仅因默认 triggerClasses 不含 upstream_403 被拒。
    expect(evaluateFallbackGrant({ ...BASE, triggerClass: 'upstream_403' })).toEqual({
      allowed: false,
      reason: 'trigger_excluded',
    });
  });

  it('passes 403 to the next gate when a policy explicitly opts in', () => {
    // policy 显式勾选 upstream_403：触发类别是本函数的最后一道闸，通过即放行
    //（kill switch 与预算闸在编排器，属于本函数之后的闸门）。
    const result = evaluateFallbackGrant({
      ...BASE,
      triggerClass: 'upstream_403',
      policy: { ...ENABLED_POLICY, triggerClasses: [...ENABLED_POLICY.triggerClasses, 'upstream_403'] },
    });
    expect(result).toEqual({ allowed: true });
  });
});
