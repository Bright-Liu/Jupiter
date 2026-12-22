import { describe, expect, it } from 'vitest';

import {
  IDENTITY_STATE_LABELS,
  IDENTITY_STATE_VALUES,
  NON_SLOT_STATES,
  SLOT_OCCUPYING_STATES,
  identityStateSchema,
  occupiesSlot,
} from '../src/identity-state.js';

describe('坐席身份七态枚举', () => {
  it('七态值全部通过校验，未知值失败', () => {
    for (const state of IDENTITY_STATE_VALUES) {
      expect(identityStateSchema.safeParse(state).success).toBe(true);
    }
    expect(identityStateSchema.safeParse('dead').success).toBe(false);
    expect(identityStateSchema.safeParse('reserve ').success).toBe(false);
  });

  it('中文展示名覆盖七态', () => {
    for (const state of IDENTITY_STATE_VALUES) {
      expect(IDENTITY_STATE_LABELS[state]?.length ?? 0).toBeGreaterThan(0);
    }
  });

  it('槽位归属：占槽位与不占槽位两集合恰好并成七态且不相交', () => {
    expect(new Set([...SLOT_OCCUPYING_STATES, ...NON_SLOT_STATES])).toEqual(new Set(IDENTITY_STATE_VALUES));
    for (const state of SLOT_OCCUPYING_STATES) {
      expect(occupiesSlot(state)).toBe(true);
    }
    for (const state of NON_SLOT_STATES) {
      expect(occupiesSlot(state)).toBe(false);
    }
  });
});
