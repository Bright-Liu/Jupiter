import { ledgerEventSchema } from '@jupiter/contracts';
import { describe, expect, it } from 'vitest';

import { LEDGER } from './pages/ledger/data.js';
import { REQUESTS } from './pages/requests/data.js';

/**
 * fixtures 与跨服务契约对齐校验（task 1.3 验收：fixtures 类型对齐 contracts）。
 * 台账与请求监控的记录行必须是合法的 contracts 台账事件。
 */
describe('fixtures 类型对齐 contracts', () => {
  it('台账页事件全部通过 ledgerEventSchema', () => {
    expect(LEDGER.events.length).toBeGreaterThan(0);
    for (const e of LEDGER.events) {
      const r = ledgerEventSchema.safeParse(e);
      if (!r.success) {
        throw new Error(`台账事件未通过 schema：${JSON.stringify(r.error.issues, null, 2)}`);
      }
    }
  });

  it('请求监控页尝试事件全部通过 ledgerEventSchema', () => {
    expect(REQUESTS.attempts.length).toBeGreaterThan(0);
    for (const e of REQUESTS.attempts) {
      const r = ledgerEventSchema.safeParse(e);
      if (!r.success) {
        throw new Error(`请求事件未通过 schema：${JSON.stringify(r.error.issues, null, 2)}`);
      }
    }
  });

  it('台账 fixtures 含通道一与通道二两种事件形态', () => {
    const channels = new Set(LEDGER.events.map((e) => e.channel));
    expect(channels.has('channel1')).toBe(true);
    expect(channels.has('channel2')).toBe(true);
    // 通道一不占槽位：pod/slot 为 null
    for (const e of LEDGER.events.filter((x) => x.channel === 'channel1')) {
      expect(e.seat.pod).toBeNull();
      expect(e.seat.slot).toBeNull();
    }
  });
});
