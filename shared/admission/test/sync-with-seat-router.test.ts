import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  AppError,
  CORRELATION_ID_PATTERN,
  DEFAULT_RETRY_AFTER_SECONDS,
  ONEAPI_REQUEST_ID_HEADER,
  REQUEST_ID_HEADER,
  RETRYABLE_CODES,
  STATUS_BY_CODE,
  generateCorrelationId,
} from '@jupiter/admission';

/**
 * 共享包运行时正本与 seat-router 字面量文件的同步校验。
 *
 * 与 shared/contracts 的 error-codes / correlation 文本测试同法：只把
 * `services/seat-router/src/{errors,correlation}.ts` 当文本读取解析，不 import 其代码。
 * 三方钉住关系：
 * - seat-router 字面量漂移 → shared/contracts 文本测试失败；
 * - 共享包运行时漂移（本测试）→ 这里失败；
 * - seat-router 侧 shim 接线被移除（例如有人重新内置实现）→ shim 断言失败。
 */

const SEAT_ROUTER_ERRORS_PATH = fileURLToPath(
  new URL('../../../services/seat-router/src/errors.ts', import.meta.url),
);
const SEAT_ROUTER_CORRELATION_PATH = fileURLToPath(
  new URL('../../../services/seat-router/src/correlation.ts', import.meta.url),
);

const errorsSource = readFileSync(SEAT_ROUTER_ERRORS_PATH, 'utf8');
const correlationSource = readFileSync(SEAT_ROUTER_CORRELATION_PATH, 'utf8');

/** 解析 seat-router 错误码联合类型行（正则与 shared/contracts/test/error-codes.test.ts 一致）。 */
const unionCodes = [...errorsSource.matchAll(/^\s*\| '([a-z0-9_]+)'/gm)].map((m) => {
  const code = m[1];
  if (code === undefined) throw new Error('正则分组缺失');
  return code;
});

/** 解析 STATUS_BY_CODE 块（正则与 shared/contracts/test/error-codes.test.ts 一致）。 */
const statusBlock = errorsSource.match(/const STATUS_BY_CODE[^{]*\{([\s\S]*?)\};/)?.[1] ?? '';
const seatStatusByCode = new Map<string, number>();
for (const match of statusBlock.matchAll(/([a-z0-9_]+):\s*(\d{3}),/g)) {
  const code = match[1];
  const status = match[2];
  if (code === undefined || status === undefined) throw new Error('正则分组缺失');
  seatStatusByCode.set(code, Number(status));
}

/** 解析 RETRYABLE_CODES 数组（正则与 shared/contracts/test/error-codes.test.ts 一致）。 */
const retryableBlock = errorsSource.match(/const RETRYABLE_CODES[\s\S]*?\(\[([\s\S]*?)\]\);/)?.[1] ?? '';
const seatRetryableCodes = [...retryableBlock.matchAll(/'([a-z0-9_]+)'/g)].map((m) => {
  const code = m[1];
  if (code === undefined) throw new Error('正则分组缺失');
  return code;
});

const seatDefaultRetryAfter = Number(errorsSource.match(/const DEFAULT_RETRY_AFTER_SECONDS = (\d+);/)?.[1]);

describe('errors.ts 字面量与共享包运行时正本同步', () => {
  it('联合类型码集合与共享包 STATUS_BY_CODE 键集合完全一致', () => {
    expect(new Set(unionCodes)).toEqual(new Set(Object.keys(STATUS_BY_CODE)));
  });

  it('STATUS_BY_CODE 逐项一致', () => {
    expect(seatStatusByCode.size).toBeGreaterThan(0);
    for (const [code, status] of seatStatusByCode) {
      expect(STATUS_BY_CODE[code as keyof typeof STATUS_BY_CODE], code).toBe(status);
    }
  });

  it('RETRYABLE_CODES 集合一致', () => {
    expect(new Set(seatRetryableCodes)).toEqual(new Set(RETRYABLE_CODES));
  });

  it('DEFAULT_RETRY_AFTER_SECONDS 一致', () => {
    expect(seatDefaultRetryAfter).toBe(DEFAULT_RETRY_AFTER_SECONDS);
  });

  it('注册表字面量直接决定共享包 AppError 的运行时映射', () => {
    for (const [code, status] of seatStatusByCode) {
      const error = new AppError(`sync probe ${code}`, { code });
      expect(error.statusCode, code).toBe(status);
    }
    for (const code of seatRetryableCodes) {
      const error = new AppError(`sync retry probe ${code}`, { code });
      expect(error.retryAfter, code).toBe(DEFAULT_RETRY_AFTER_SECONDS);
    }
  });

  it('seat-router 侧 AppError 保持 re-export shim（字面量之外不得重新内置实现）', () => {
    expect(errorsSource).toContain("export { AppError } from '@jupiter/admission';");
    expect(errorsSource).toContain("export type { AppErrorInit } from '@jupiter/admission';");
    // 注册表查找逻辑不得回到 seat-router 本地：类体内不允许再出现 STATUS_BY_CODE 的消费代码。
    expect(errorsSource).not.toMatch(/class AppError[\s\S]*?Object\.hasOwn/);
  });
});

describe('correlation.ts 字面量与共享包运行时正本同步', () => {
  it('请求头与响应头常量一致', () => {
    const requestIdHeader = correlationSource.match(/const REQUEST_ID_HEADER = '([^']+)';/)?.[1];
    const oneapiHeader = correlationSource.match(/const ONEAPI_REQUEST_ID_HEADER = '([^']+)';/)?.[1];
    expect(requestIdHeader).toBe(REQUEST_ID_HEADER);
    expect(oneapiHeader).toBe(ONEAPI_REQUEST_ID_HEADER);
  });

  it('关联 ID 字符约束与实现一致', () => {
    const implementedPattern = correlationSource.match(/CORRELATION_ID_PATTERN = \/(.+?)\/;/)?.[1];
    expect(implementedPattern).toBe(CORRELATION_ID_PATTERN.source);
  });

  it('生成前缀保持 req_<uuid> 形态且满足关联 ID 约束', () => {
    // 生成前缀在 seat-router 原文件中是 generateCorrelationId 内联模板（非命名常量），
    // 随函数体一并迁入共享包；这里钉运行时形态，seat-router 侧由其单测断言同一形态。
    const generated = generateCorrelationId();
    expect(generated).toMatch(/^req_[0-9a-f-]{36}$/);
    expect(CORRELATION_ID_PATTERN.test(generated)).toBe(true);
    expect(correlationSource).toContain('否则生成 `req_<uuid>`');
  });

  it('seat-router 侧函数保持 re-export shim（不得重新内置实现）', () => {
    expect(correlationSource).toContain(
      "export { correlationHook, generateCorrelationId } from '@jupiter/admission';",
    );
  });
});
