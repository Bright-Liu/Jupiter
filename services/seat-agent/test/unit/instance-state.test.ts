// Task 9 Step 1（tasks.md 3.3）：七态实例状态机单测（转换合法性表）。
//
// 简报 a) 合法表逐字：starting→ready|unhealthy|stopped、ready↔busy、ready→idle、
// busy→draining、draining→stopped（在途清空后回 ready 不合法——排空后只能 stopped，
// 按 design D5 定）、任意→unhealthy（进程退出）、unhealthy→stopped|starting（按配置重启）。
// 另有两条 stop 边是简报自身接口的必然要求（reaper 对 idle 实例执行 stop → stopped、
// spec「强制停止接口」对非 busy 活实例生效）：ready→stopped、idle→stopped；
// busy 无直停边，必须先 draining（spec「优雅排空」）。
// 简报 b) 非法转换 throw：transition() 对非法边抛 IllegalTransitionError。
import { describe, expect, test } from 'vitest';
import {
  INSTANCE_STATE_VALUES,
  IllegalTransitionError,
  canTransition,
  transition,
} from '../../src/instance-state.ts';

describe('七态取值集合', () => {
  test('INSTANCE_STATE_VALUES 与简报七态逐字一致', () => {
    expect([...INSTANCE_STATE_VALUES]).toEqual([
      'starting',
      'ready',
      'busy',
      'idle',
      'unhealthy',
      'draining',
      'stopped',
    ]);
  });
});

describe('canTransition 合法表（简报 a 逐字）', () => {
  test('starting→ready|unhealthy|stopped', () => {
    expect(canTransition('starting', 'ready')).toBe(true);
    expect(canTransition('starting', 'unhealthy')).toBe(true);
    expect(canTransition('starting', 'stopped')).toBe(true);
  });

  test('ready↔busy', () => {
    expect(canTransition('ready', 'busy')).toBe(true);
    expect(canTransition('busy', 'ready')).toBe(true);
  });

  test('ready→idle', () => {
    expect(canTransition('ready', 'idle')).toBe(true);
  });

  test('busy→draining', () => {
    expect(canTransition('busy', 'draining')).toBe(true);
  });

  test('draining→stopped（D5：排空后只能 stopped，draining→ready 不合法）', () => {
    expect(canTransition('draining', 'stopped')).toBe(true);
    expect(canTransition('draining', 'ready')).toBe(false);
  });

  test('任意非终态→unhealthy（进程退出）；stopped 与 unhealthy 自身除外', () => {
    for (const from of ['starting', 'ready', 'busy', 'idle', 'draining'] as const) {
      expect(canTransition(from, 'unhealthy'), `${from}→unhealthy`).toBe(true);
    }
    expect(canTransition('stopped', 'unhealthy')).toBe(false);
    expect(canTransition('unhealthy', 'unhealthy')).toBe(false);
  });

  test('unhealthy→stopped|starting（按配置重启）', () => {
    expect(canTransition('unhealthy', 'stopped')).toBe(true);
    expect(canTransition('unhealthy', 'starting')).toBe(true);
  });

  test('stop 边：ready→stopped 与 idle→stopped（reaper 与强制停止接口需要）', () => {
    expect(canTransition('ready', 'stopped')).toBe(true);
    expect(canTransition('idle', 'stopped')).toBe(true);
  });
});

describe('canTransition 非法表', () => {
  test('终态 stopped 无出边', () => {
    for (const to of INSTANCE_STATE_VALUES) {
      expect(canTransition('stopped', to), `stopped→${to}`).toBe(false);
    }
  });

  test('unhealthy 只能 stopped|starting', () => {
    for (const to of ['ready', 'busy', 'idle', 'draining'] as const) {
      expect(canTransition('unhealthy', to), `unhealthy→${to}`).toBe(false);
    }
  });

  test('busy 无直停/直闲边：必须先 draining（spec 优雅排空）', () => {
    expect(canTransition('busy', 'stopped')).toBe(false);
    expect(canTransition('busy', 'idle')).toBe(false);
  });

  test('除 unhealthy 重启外不能跳回 starting', () => {
    for (const from of ['ready', 'busy', 'idle', 'draining', 'stopped'] as const) {
      expect(canTransition(from, 'starting'), `${from}→starting`).toBe(false);
    }
  });

  test('不能跨越 busy 直接 draining/不能从 idle 直接 draining', () => {
    expect(canTransition('ready', 'draining')).toBe(false);
    expect(canTransition('idle', 'draining')).toBe(false);
    expect(canTransition('starting', 'busy')).toBe(false);
    expect(canTransition('starting', 'idle')).toBe(false);
    expect(canTransition('starting', 'draining')).toBe(false);
  });

  test('自转换全部非法（状态推进由事件驱动，不接受自环）', () => {
    for (const state of INSTANCE_STATE_VALUES) {
      expect(canTransition(state, state), `${state}→${state}`).toBe(false);
    }
  });
});

describe('transition 非法转换 throw（简报 b）', () => {
  test('非法转换抛 IllegalTransitionError 且携带 from/to', () => {
    expect(() => transition('draining', 'ready')).toThrow(IllegalTransitionError);
    try {
      transition('stopped', 'ready');
      expect.unreachable('stopped→ready 应当 throw');
    } catch (err) {
      expect(err).toBeInstanceOf(IllegalTransitionError);
      const e = err as IllegalTransitionError;
      expect(e.from).toBe('stopped');
      expect(e.to).toBe('ready');
    }
  });

  test('合法转换返回目标态', () => {
    expect(transition('starting', 'ready')).toBe('ready');
    expect(transition('busy', 'draining')).toBe('draining');
    expect(transition('unhealthy', 'starting')).toBe('starting');
  });
});
