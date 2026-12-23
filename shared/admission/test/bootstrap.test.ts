import { describe, expect, it } from 'vitest';
import * as admission from '@jupiter/admission';

describe('@jupiter/admission 包骨架冒烟', () => {
  it('根入口可加载（vitest + tsc exports 接线正确）', () => {
    expect(admission).toBeTypeOf('object');
  });
});
