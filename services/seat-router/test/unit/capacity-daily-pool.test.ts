import { describe, expect, it } from 'vitest';

import { computeDailyPoolActiveFloor } from '../../src/capacity/daily-pool.js';
import { AppError } from '../../src/errors.js';

/**
 * 通道一日池活跃身份下限的纯逻辑契约（specs/capacity-control「通道一日池容量视图」）。
 *
 * 语义基线（brief 逐字钉死）：
 * - activeFloor = ceil(D ÷ (daily_cap × r))，公式字面量随结果返回。
 * - estimate 恒 true：E8 未确认日池口径前，结果一律标注估算，不是上游硬限制。
 * - 输入校验：demand 整数 ≥0、dailyCap 整数 ≥1、targetRatio ∈ (0,1]；
 *   非法抛 AppError code='invalid_daily_pool_params' statusCode=400。
 */

/** 断言输入非法：抛 AppError 且 code/statusCode 逐字命中 400 带外码约定。 */
function expectInvalid(input: { demand: number; dailyCap: number; targetRatio: number }): void {
  expect(() => computeDailyPoolActiveFloor(input)).toThrowError(AppError);
  try {
    computeDailyPoolActiveFloor(input);
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    if (error instanceof AppError) {
      expect(error.code).toBe('invalid_daily_pool_params');
      expect(error.statusCode).toBe(400);
    }
  }
}

describe('computeDailyPoolActiveFloor：公式值', () => {
  it('brief 钉死样例：demand=10、cap=4、r=0.5 → ceil(5)=5', () => {
    const result = computeDailyPoolActiveFloor({ demand: 10, dailyCap: 4, targetRatio: 0.5 });
    expect(result.activeFloor).toBe(5);
  });

  it('除不尽向上取整：demand=7、cap=4、r=0.5 → ceil(3.5)=4', () => {
    expect(computeDailyPoolActiveFloor({ demand: 7, dailyCap: 4, targetRatio: 0.5 }).activeFloor).toBe(4);
  });

  it('整除不加一：demand=8、cap=4、r=0.5 → 恰为 4', () => {
    expect(computeDailyPoolActiveFloor({ demand: 8, dailyCap: 4, targetRatio: 0.5 }).activeFloor).toBe(4);
  });

  it('demand=0 → activeFloor=0（无需求不要求活跃身份）', () => {
    expect(computeDailyPoolActiveFloor({ demand: 0, dailyCap: 4, targetRatio: 0.5 }).activeFloor).toBe(0);
  });

  it('大 daily_cap 下限仍 ≥1：demand=1、cap=100、r=0.2 → ceil(0.05)=1', () => {
    expect(computeDailyPoolActiveFloor({ demand: 1, dailyCap: 100, targetRatio: 0.2 }).activeFloor).toBe(1);
  });

  it('r=1 边界合法：demand=9、cap=3、r=1 → 3', () => {
    expect(computeDailyPoolActiveFloor({ demand: 9, dailyCap: 3, targetRatio: 1 }).activeFloor).toBe(3);
  });
});

describe('computeDailyPoolActiveFloor：返回形状', () => {
  it('formula 字面量逐字、estimate 恒 true、inputs 原样回显', () => {
    const input = { demand: 10, dailyCap: 4, targetRatio: 0.5 };
    const result = computeDailyPoolActiveFloor(input);
    expect(result.formula).toBe('D ÷ (daily_cap × r)');
    expect(result.estimate).toBe(true);
    expect(result.inputs).toEqual(input);
  });

  it('估算标注不因输入变化：任意合法输入 estimate 都为 true', () => {
    expect(computeDailyPoolActiveFloor({ demand: 0, dailyCap: 1, targetRatio: 1 }).estimate).toBe(true);
    expect(computeDailyPoolActiveFloor({ demand: 999, dailyCap: 7, targetRatio: 0.85 }).estimate).toBe(true);
  });
});

describe('computeDailyPoolActiveFloor：输入校验（AppError 400）', () => {
  it('demand 非法：负数与小数都拒', () => {
    expectInvalid({ demand: -1, dailyCap: 4, targetRatio: 0.5 });
    expectInvalid({ demand: 1.5, dailyCap: 4, targetRatio: 0.5 });
  });

  it('dailyCap 非法：0 与小数都拒', () => {
    expectInvalid({ demand: 10, dailyCap: 0, targetRatio: 0.5 });
    expectInvalid({ demand: 10, dailyCap: 2.5, targetRatio: 0.5 });
  });

  it('targetRatio 非法：0、负数、超过 1 都拒', () => {
    expectInvalid({ demand: 10, dailyCap: 4, targetRatio: 0 });
    expectInvalid({ demand: 10, dailyCap: 4, targetRatio: -0.25 });
    expectInvalid({ demand: 10, dailyCap: 4, targetRatio: 1.5 });
  });

  it('NaN 输入一律拒', () => {
    expectInvalid({ demand: Number.NaN, dailyCap: 4, targetRatio: 0.5 });
    expectInvalid({ demand: 10, dailyCap: Number.NaN, targetRatio: 0.5 });
    expectInvalid({ demand: 10, dailyCap: 4, targetRatio: Number.NaN });
  });
});
