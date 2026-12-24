import { describe, expect, it } from 'vitest';

import { DEFAULT_CLASSIFICATION_RULES } from '../../src/scheduling/fault-handler.js';
import {
  classifyUpstreamError,
  type ClassificationRules,
} from '../../src/scheduling/upstream-error-classifier.js';

/**
 * 上游错误分类器单测（tasks.md 3.1 Step 1）。
 *
 * - 覆盖配额类/限速类 429 样本、403 四分类、5xx 优先、未知类别与规则边界。
 * - 分类只做纯函数判定：规则由调用方注入（生产来自 scheduling_policy JSON 的
 *   classification 键，缺省传 fault-handler.ts 的 DEFAULT_CLASSIFICATION_RULES）。
 * - 未知类别绝不迁移状态是消费方（FaultHandler）的纪律，本文件只锁「判定结果正确」。
 */

/** 与生产默认表同构的最小规则夹具（小写书写，验证匹配大小写不敏感）。 */
function makeRules(overrides: Partial<ClassificationRules> = {}): ClassificationRules {
  return {
    quota429Patterns: ['resource_exhausted', 'quotafailure', 'quota exceeded'],
    rateLimit429Patterns: ['rate_limit_exceeded', 'rate limit', 'too many requests'],
    tos403Patterns: ['terms of service', 'account suspended'],
    auth403Patterns: ['unauthenticated', 'invalid api key'],
    modelDeny403Patterns: ['not allowed to access model', 'does not have access to model'],
    humanVerification403Patterns: ['unusual traffic', 'captcha'],
    ...overrides,
  };
}

describe('classifyUpstreamError（上游错误分类）', () => {
  describe('429 两分类', () => {
    it('配额类样本判 quota_429：errorClass 与 message 都参与匹配', () => {
      expect(
        classifyUpstreamError({ httpStatus: 429, errorClass: 'RESOURCE_EXHAUSTED', rules: makeRules() })
      ).toEqual({ kind: 'quota_429' });
      expect(
        classifyUpstreamError({ httpStatus: 429, message: 'QuotaFailure: per-project quota exceeded', rules: makeRules() })
      ).toEqual({ kind: 'quota_429' });
      expect(
        classifyUpstreamError({ httpStatus: 429, message: 'Quota exceeded for this project', rules: makeRules() })
      ).toEqual({ kind: 'quota_429' });
    });

    it('限速类样本判 rate_limit_429', () => {
      expect(
        classifyUpstreamError({ httpStatus: 429, errorClass: 'RATE_LIMIT_EXCEEDED', rules: makeRules() })
      ).toEqual({ kind: 'rate_limit_429' });
      expect(
        classifyUpstreamError({ httpStatus: 429, message: 'Rate limit exceeded, retry after 30s', rules: makeRules() })
      ).toEqual({ kind: 'rate_limit_429' });
      expect(
        classifyUpstreamError({ httpStatus: 429, message: 'Too Many Requests', rules: makeRules() })
      ).toEqual({ kind: 'rate_limit_429' });
    });

    it('规则大小写不敏感：混合大小写样本仍判对类', () => {
      expect(
        classifyUpstreamError({ httpStatus: 429, errorClass: 'Resource_Exhausted', rules: makeRules() })
      ).toEqual({ kind: 'quota_429' });
      expect(
        classifyUpstreamError({ httpStatus: 429, message: 'RATE LIMIT EXCEEDED', rules: makeRules() })
      ).toEqual({ kind: 'rate_limit_429' });
    });

    it('429 同一消息同时命中配额与限速模式：配额优先（分类 union 声明顺序）', () => {
      const message = 'resource_exhausted after rate limit exceeded';
      expect(classifyUpstreamError({ httpStatus: 429, message, rules: makeRules() })).toEqual({ kind: 'quota_429' });
    });

    it('429 无匹配模式或无错误文本：unknown（未知类别不误判）', () => {
      expect(
        classifyUpstreamError({ httpStatus: 429, message: 'backend hiccup', rules: makeRules() })
      ).toEqual({ kind: 'unknown' });
      expect(classifyUpstreamError({ httpStatus: 429, rules: makeRules() })).toEqual({ kind: 'unknown' });
    });
  });

  describe('403 四分类', () => {
    it('条款/认证/模型白名单拒绝/人机验证样本各判对类', () => {
      expect(
        classifyUpstreamError({ httpStatus: 403, message: 'Account suspended: Terms of Service violation', rules: makeRules() })
      ).toEqual({ kind: 'tos_403' });
      expect(
        classifyUpstreamError({ httpStatus: 403, errorClass: 'UNAUTHENTICATED', rules: makeRules() })
      ).toEqual({ kind: 'auth_403' });
      expect(
        classifyUpstreamError({ httpStatus: 403, message: 'Invalid API key provided', rules: makeRules() })
      ).toEqual({ kind: 'auth_403' });
      expect(
        classifyUpstreamError({ httpStatus: 403, message: 'You are not allowed to access model gemini-x', rules: makeRules() })
      ).toEqual({ kind: 'model_deny_403' });
      expect(
        classifyUpstreamError({ httpStatus: 403, message: 'Unusual traffic detected, please complete captcha', rules: makeRules() })
      ).toEqual({ kind: 'human_verification_403' });
    });

    it('403 同一消息命中多类：按条款→认证→模型拒绝→人机验证顺序取先', () => {
      expect(
        classifyUpstreamError({ httpStatus: 403, message: 'terms of service review, unauthenticated', rules: makeRules() })
      ).toEqual({ kind: 'tos_403' });
      expect(
        classifyUpstreamError({ httpStatus: 403, message: 'unauthenticated and not allowed to access model', rules: makeRules() })
      ).toEqual({ kind: 'auth_403' });
    });

    it('403 无匹配返回 unknown；样本大小写不敏感', () => {
      expect(
        classifyUpstreamError({ httpStatus: 403, message: 'mystery denial', rules: makeRules() })
      ).toEqual({ kind: 'unknown' });
      expect(
        classifyUpstreamError({ httpStatus: 403, message: 'ACCOUNT SUSPENDED', rules: makeRules() })
      ).toEqual({ kind: 'tos_403' });
    });
  });

  describe('5xx 与其他状态', () => {
    it('5xx 一律 server_5xx：即使文本像配额错误也不判配额（spec：Google 5xx 不计为用完）', () => {
      expect(classifyUpstreamError({ httpStatus: 500, rules: makeRules() })).toEqual({ kind: 'server_5xx' });
      expect(
        classifyUpstreamError({ httpStatus: 503, message: 'resource_exhausted-like internal error', rules: makeRules() })
      ).toEqual({ kind: 'server_5xx' });
      expect(
        classifyUpstreamError({ httpStatus: 599, errorClass: 'quota exceeded', rules: makeRules() })
      ).toEqual({ kind: 'server_5xx' });
    });

    it('非 429/403/5xx 状态：unknown（分类器只认这三组）', () => {
      expect(
        classifyUpstreamError({ httpStatus: 400, message: 'resource_exhausted', rules: makeRules() })
      ).toEqual({ kind: 'unknown' });
      expect(
        classifyUpstreamError({ httpStatus: 401, message: 'unauthenticated', rules: makeRules() })
      ).toEqual({ kind: 'unknown' });
    });
  });

  describe('规则边界', () => {
    it('全部模式数组为空：任何文本都判 unknown（空规则不误判）', () => {
      const emptyRules = makeRules({
        quota429Patterns: [],
        rateLimit429Patterns: [],
        tos403Patterns: [],
        auth403Patterns: [],
        modelDeny403Patterns: [],
        humanVerification403Patterns: [],
      });
      expect(
        classifyUpstreamError({ httpStatus: 429, message: 'RESOURCE_EXHAUSTED', rules: emptyRules })
      ).toEqual({ kind: 'unknown' });
    });

    it('空字符串模式不命中任何文本（防御空模式）', () => {
      expect(
        classifyUpstreamError({ httpStatus: 429, message: 'anything', rules: makeRules({ quota429Patterns: [''] }) })
      ).toEqual({ kind: 'unknown' });
    });
  });

  describe('空 rules 用默认表（fault-handler 的 DEFAULT_CLASSIFICATION_RULES）', () => {
    it('默认表把 canonical 样本各判对类：配额/限速/403 四类', () => {
      expect(
        classifyUpstreamError({ httpStatus: 429, errorClass: 'RESOURCE_EXHAUSTED', rules: DEFAULT_CLASSIFICATION_RULES })
      ).toEqual({ kind: 'quota_429' });
      expect(
        classifyUpstreamError({ httpStatus: 429, message: 'QuotaFailure for project', rules: DEFAULT_CLASSIFICATION_RULES })
      ).toEqual({ kind: 'quota_429' });
      expect(
        classifyUpstreamError({ httpStatus: 429, errorClass: 'RATE_LIMIT_EXCEEDED', rules: DEFAULT_CLASSIFICATION_RULES })
      ).toEqual({ kind: 'rate_limit_429' });
      expect(
        classifyUpstreamError({ httpStatus: 429, message: 'Too many requests, slow down', rules: DEFAULT_CLASSIFICATION_RULES })
      ).toEqual({ kind: 'rate_limit_429' });
      expect(
        classifyUpstreamError({ httpStatus: 403, message: 'Account suspended for policy violation', rules: DEFAULT_CLASSIFICATION_RULES })
      ).toEqual({ kind: 'tos_403' });
      expect(
        classifyUpstreamError({ httpStatus: 403, errorClass: 'Unauthenticated', rules: DEFAULT_CLASSIFICATION_RULES })
      ).toEqual({ kind: 'auth_403' });
      expect(
        classifyUpstreamError({ httpStatus: 403, message: 'This model is not supported for your account', rules: DEFAULT_CLASSIFICATION_RULES })
      ).toEqual({ kind: 'model_deny_403' });
      expect(
        classifyUpstreamError({ httpStatus: 403, message: 'Our systems have detected unusual traffic', rules: DEFAULT_CLASSIFICATION_RULES })
      ).toEqual({ kind: 'human_verification_403' });
    });

    it('默认表对 5xx、无关文本与未知状态码返回 server_5xx/unknown（默认表不误判）', () => {
      expect(classifyUpstreamError({ httpStatus: 503, rules: DEFAULT_CLASSIFICATION_RULES })).toEqual({ kind: 'server_5xx' });
      expect(
        classifyUpstreamError({ httpStatus: 429, message: 'unmapped upstream text', rules: DEFAULT_CLASSIFICATION_RULES })
      ).toEqual({ kind: 'unknown' });
      expect(
        classifyUpstreamError({ httpStatus: 403, message: 'mystery denial', rules: DEFAULT_CLASSIFICATION_RULES })
      ).toEqual({ kind: 'unknown' });
      expect(
        classifyUpstreamError({ httpStatus: 400, message: 'unauthenticated', rules: DEFAULT_CLASSIFICATION_RULES })
      ).toEqual({ kind: 'unknown' });
    });
  });
});
