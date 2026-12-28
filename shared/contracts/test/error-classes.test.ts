import { describe, expect, it } from 'vitest';

import {
  ERROR_CODE_CATALOG,
  FORBIDDEN_ERROR_CLASSES,
  LEDGER_ERROR_BUCKETS,
  LEDGER_ERROR_CLASS_VALUES,
  RATE_LIMITED_ERROR_CLASSES,
  classifyLedgerErrorClass,
} from '../src/index.js';

/**
 * 台账 error_class 词表→分类桶单测（complete-ledger-pipeline tasks 1.1 / design.md D8）。
 *
 * 词表只喂分类桶映射，不是 ingest 校验器：error_class 保持自由字符串入库，
 * 未登记值归 unclassified、不进 429/403 计数。聚合 SQL 的参数数组只能从
 * RATE_LIMITED_ERROR_CLASSES / FORBIDDEN_ERROR_CLASSES 导出（tasks 3.1）。
 */

describe('classifyLedgerErrorClass：词表→分类桶逐码归属', () => {
  it('rate_limited 桶成员逐码归类', () => {
    for (const value of RATE_LIMITED_ERROR_CLASSES) {
      expect(classifyLedgerErrorClass(value), `${value} 应归 rate_limited`).toBe('rate_limited');
    }
  });

  it('forbidden 桶成员逐码归类', () => {
    for (const value of FORBIDDEN_ERROR_CLASSES) {
      expect(classifyLedgerErrorClass(value), `${value} 应归 forbidden`).toBe('forbidden');
    }
  });

  it('agy-shell 实际产出形态（channel_frozen 进 forbidden，其余归 unclassified）', () => {
    expect(classifyLedgerErrorClass('channel_frozen')).toBe('forbidden');
    for (const value of ['rate_limit', 'tos_violation', 'auth', 'identity_cooldown', 'client_disconnected', 'other']) {
      expect(classifyLedgerErrorClass(value), `${value} 不进任何计数桶`).toBe('unclassified');
    }
  });

  it('assistant-adapter 实际产出形态（429/403 进桶，其余归 unclassified）', () => {
    expect(classifyLedgerErrorClass('upstream_status_429')).toBe('rate_limited');
    expect(classifyLedgerErrorClass('upstream_status_403')).toBe('forbidden');
    for (const value of ['upstream_status_401', 'upstream_status_500', 'upstream_body', 'identity_unavailable', 'invalid_request']) {
      expect(classifyLedgerErrorClass(value), `${value} 不进任何计数桶`).toBe('unclassified');
    }
  });

  it('本地终态类与预留位归 unclassified', () => {
    for (const value of ['round_timeout', 'upstream_unavailable', 'cancelled', 'internal']) {
      expect(classifyLedgerErrorClass(value), `${value} 不进任何计数桶`).toBe('unclassified');
    }
  });

  it('draft 预置映射：daily_quota_exhausted 归 rate_limited（目录转正前生产不产出）', () => {
    expect(classifyLedgerErrorClass('daily_quota_exhausted')).toBe('rate_limited');
  });

  it('未登记字符串与空值归 unclassified，不抛错', () => {
    expect(classifyLedgerErrorClass('not_in_the_vocabulary')).toBe('unclassified');
    expect(classifyLedgerErrorClass('429')).toBe('unclassified');
    expect(classifyLedgerErrorClass('')).toBe('unclassified');
    expect(classifyLedgerErrorClass(null)).toBe('unclassified');
    expect(classifyLedgerErrorClass(undefined)).toBe('unclassified');
  });
});

describe('词表与桶数组的结构约束', () => {
  it('两个桶成员数组互不相交', () => {
    const overlap = RATE_LIMITED_ERROR_CLASSES.filter((value) =>
      FORBIDDEN_ERROR_CLASSES.includes(value),
    );
    expect(overlap).toEqual([]);
  });

  it('桶成员都是已登记词表值', () => {
    for (const value of [...RATE_LIMITED_ERROR_CLASSES, ...FORBIDDEN_ERROR_CLASSES]) {
      expect(
        LEDGER_ERROR_CLASS_VALUES.includes(value as never),
        `${value} 必须登记进 LEDGER_ERROR_CLASS_VALUES`,
      ).toBe(true);
    }
  });

  it('词表值唯一且桶取值封闭', () => {
    expect(new Set(LEDGER_ERROR_CLASS_VALUES).size).toBe(LEDGER_ERROR_CLASS_VALUES.length);
    expect([...LEDGER_ERROR_BUCKETS]).toEqual(['rate_limited', 'forbidden', 'unclassified']);
  });

  it('平台码子集与 ERROR_CODE_CATALOG 对齐（draft 标记逐项核对）', () => {
    const draftPlatformCodes = ['daily_quota_exhausted'];
    const availablePlatformCodes = [
      'model_not_allowed',
      'source_ip_not_allowed',
      'caller_rpm_limit_exceeded',
      'caller_concurrency_limit_exceeded',
    ];
    for (const code of availablePlatformCodes) {
      const entry = ERROR_CODE_CATALOG.find((e) => e.code === code);
      expect(entry, `${code} 必须在错误码目录中`).toBeDefined();
      expect(entry?.draft, `${code} 必须是非 draft 码`).toBe(false);
    }
    const draftEntry = ERROR_CODE_CATALOG.find((e) => e.code === draftPlatformCodes[0]);
    expect(draftEntry?.draft, 'daily_quota_exhausted 必须保持 draft=true').toBe(true);
  });

  it('channel_frozen_by_tos 不在词表中（实际不存在该产出码，正确码是 channel_frozen）', () => {
    expect(LEDGER_ERROR_CLASS_VALUES.includes('channel_frozen_by_tos' as never)).toBe(false);
    expect(LEDGER_ERROR_CLASS_VALUES.includes('channel_frozen' as never)).toBe(true);
  });
});
