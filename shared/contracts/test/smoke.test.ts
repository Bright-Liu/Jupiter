import { describe, expect, it } from 'vitest';

import * as contracts from '../src/index.js';

describe('包骨架冒烟', () => {
  it('契约包可导入且导出版本常量', () => {
    expect(contracts.CONTRACTS_VERSION).toBe('0.1.0');
  });
});
