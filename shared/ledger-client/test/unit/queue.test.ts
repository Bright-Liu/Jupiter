import { describe, expect, it } from 'vitest';

import type { LedgerEvent } from '@jupiter/contracts';

import type { StartRecord } from '../../src/events.js';
import { BoundedQueue, type QueueItem } from '../../src/queue.js';

/**
 * BoundedQueue 行为用例（tasks 2.2 前半：有界写入队列）。
 *
 * 队列只按 kind 做驱逐决策、从不读取 record 内容，所以用例里的
 * record 用带 tag 的最小假对象填充，靠 tag 断言顺序与驱逐对象。
 */

/** 假 record 的公共形状：仅用于测试断言顺序。 */
interface TaggedRecord {
  tag: string;
}

/** 构造 start 项：record 类型对齐 QueueItem，内容用假对象。 */
function startItem(tag: string): QueueItem {
  return { kind: 'start', record: { tag } as unknown as StartRecord };
}

/** 构造 end 项：record 类型对齐 QueueItem，内容用假对象。 */
function endItem(tag: string): QueueItem {
  return { kind: 'end', record: { tag } as unknown as LedgerEvent };
}

/** 读取测试假 record 上的 tag。 */
function tagOf(item: QueueItem): string {
  return (item.record as TaggedRecord).tag;
}

describe('BoundedQueue', () => {
  it('用例 1：容量 3 塞满 start 后 push end，驱逐最旧 start 项', () => {
    const queue = new BoundedQueue(3);
    const evicted: QueueItem[] = [];
    const onEvicted = (item: QueueItem) => {
      evicted.push(item);
    };

    const s1 = startItem('s1');
    queue.push(s1, onEvicted);
    queue.push(startItem('s2'), onEvicted);
    queue.push(startItem('s3'), onEvicted);
    queue.push(endItem('e1'), onEvicted);

    expect(queue.size).toBe(3);
    expect(evicted).toEqual([s1]);
  });

  it('用例 2：队列含 start 与 end 时，优先驱逐最旧 end 项', () => {
    const queue = new BoundedQueue(3);
    const evicted: QueueItem[] = [];

    queue.push(startItem('s1'));
    queue.push(endItem('e1'));
    queue.push(endItem('e2'));
    queue.push(endItem('e3'), (item) => {
      evicted.push(item);
    });

    expect(queue.size).toBe(3);
    expect(evicted).toHaveLength(1);
    expect(tagOf(evicted[0] as QueueItem)).toBe('e1');

    // 剩余顺序：start1 留在队头，新 end 追加到队尾。
    const rest = queue.drain(3);
    expect(rest.map(tagOf)).toEqual(['s1', 'e2', 'e3']);
  });

  it('用例 3：drain 取走最旧 N 项保序，restore 放回队头且顺序不变', () => {
    const queue = new BoundedQueue(5);
    queue.push(startItem('s1'));
    queue.push(endItem('e1'));
    queue.push(endItem('e2'));

    const batch = queue.drain(2);
    expect(batch.map(tagOf)).toEqual(['s1', 'e1']);
    expect(queue.size).toBe(1);

    // 模拟写入期间又有新事件入队。
    queue.push(startItem('s2'));
    queue.push(endItem('e3'));

    // 批次写入失败：失败批次按原顺序放回队头。
    queue.restore(batch);
    expect(queue.size).toBe(5);

    // drain 超过当前 size 时只取全部现有项。
    expect(queue.drain(10).map(tagOf)).toEqual(['s1', 'e1', 'e2', 's2', 'e3']);
    expect(queue.size).toBe(0);

    // 空队列 drain 返回空数组。
    expect(queue.drain(3)).toEqual([]);
  });

  it('用例 4：容量 100 下同步 push 一万次，不抛错不阻塞', () => {
    const queue = new BoundedQueue(100);
    let evictedCount = 0;

    const startedAt = Date.now();
    for (let i = 0; i < 10_000; i += 1) {
      const item = i % 2 === 0 ? startItem(`s${i}`) : endItem(`e${i}`);
      queue.push(item, () => {
        evictedCount += 1;
      });
    }
    const elapsedMs = Date.now() - startedAt;

    // 容量恒定：进 1 万条、留 100 条，其余全部经回调计数驱逐。
    expect(queue.size).toBe(100);
    expect(evictedCount).toBe(9_900);
    // 同步循环的粗粒度防阻塞护栏；正常远低于该阈值。
    expect(elapsedMs).toBeLessThan(1_000);
  });
});
