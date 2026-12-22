/**
 * 有界写入队列（tasks 2.2 前半）。
 *
 * 职责：在台账批量写入（后续任务的 LedgerClient）与事件产生方之间做缓冲。
 * 队列容量有限，满了不能阻塞调用方，也不能丢开始记录：驱逐策略优先牺牲
 * 已结束的 end 项（信息价值低），只剩 start 项时才驱逐最旧的 start 项。
 *
 * 实现约束（add-seat-ledger design）：容量 ≤ 1 万，数组 + splice/unshift
 * 的朴素实现足够；push 必须同步返回、永不阻塞、永不抛错。
 */

import type { LedgerEvent } from '@jupiter/contracts';

import type { StartRecord } from './events.js';

/** 队列元素：kind 区分开始/结束，record 是对应的待写入数据。 */
export interface QueueItem {
  kind: 'start' | 'end';
  record: StartRecord | LedgerEvent;
}

/** 被驱逐项的交付回调：调用方用它对丢弃的事件计数或打日志。 */
export type EvictCallback = (item: QueueItem) => void;

export class BoundedQueue {
  private readonly capacity: number;
  private items: QueueItem[] = [];

  constructor(capacity: number) {
    // 容量下限 1：保证满员时驱逐逻辑总有候选项，类对非法入参也保持行为完整。
    this.capacity = Number.isFinite(capacity) && capacity >= 1 ? Math.floor(capacity) : 1;
  }

  get size(): number {
    return this.items.length;
  }

  /**
   * 入队：同步返回、永不阻塞、永不抛错。
   *
   * 未满时直接追加；已满时先驱逐一个再追加。驱逐对象：从队头找最旧的
   * end 项；一个 end 都没有（全是 start）时驱逐队头（最旧的 start 项）。
   * 被驱逐项经 onEvicted 交付；未传回调则直接丢弃。
   */
  push(item: QueueItem, onEvicted?: EvictCallback): void {
    if (this.items.length < this.capacity) {
      this.items.push(item);
      return;
    }

    const firstEndIndex = this.items.findIndex((candidate) => candidate.kind === 'end');
    // findIndex 返回 -1 表示没有 end 项，此时驱逐队头；splice 收到 -1 会误删队尾，须先归零。
    const evictIndex = firstEndIndex === -1 ? 0 : firstEndIndex;
    const [evicted] = this.items.splice(evictIndex, 1);
    this.items.push(item);

    if (evicted !== undefined && onEvicted !== undefined) {
      try {
        onEvicted(evicted);
      } catch {
        // 被驱逐项此刻已移出队列、无法回滚；回调异常不外传，维持 push 的永不抛错契约。
      }
    }
  }

  /**
   * 取走最旧的 max 项并按原顺序返回；max 大于当前 size 时取走全部，
   * max 非正数时返回空数组（splice 对非正 deleteCount 的行为）。
   */
  drain(max: number): QueueItem[] {
    return this.items.splice(0, Math.min(max, this.items.length));
  }

  /**
   * 把失败批次放回队头，且保持 items 的原有顺序。
   *
   * 不做容量裁剪、不驱逐、不回调：restore 的输入是之前 drain 出来的
   * 批次，调用方「drain 后原样放回」的用法下 size 不会超过容量。
   */
  restore(items: QueueItem[]): void {
    if (items.length === 0) return;
    this.items.unshift(...items);
  }
}
