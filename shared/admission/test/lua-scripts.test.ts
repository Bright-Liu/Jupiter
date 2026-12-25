import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { CONCURRENCY_RENEW_SCRIPT, CONCURRENCY_SCRIPT, RPM_SCRIPT } from '@jupiter/admission';

/**
 * Lua 脚本内联防漂移测试。
 *
 * 三个脚本常量的正本已内联进 src/admission/scripts.ts（历史上的 .lua 正本已随内联删除）。
 * 为防转写漂移，内联前的最后一份 .lua 正本（删除前的最后一个提交 74369f8）已固化为库内
 * 夹具 test/fixtures/admission-scripts/*.lua，这里用 fs 读取夹具与导出常量逐字节比对，
 * 把常量钉死在正本上。
 *
 * 历史说明：早期版本用 git show 读取锚定提交 cbe6052，该提交因 rebase 已不在当前历史中，
 * 遂改用库内夹具（夹具内容与 74369f8 的 .lua 逐字节一致，shasum 校验通过）。
 *
 * 若未来有意修改脚本内容：先更新 fixtures 下的正本夹具，再改 src/admission/scripts.ts
 * 的常量，commit message 说明脚本语义变更（Redis 端原子语义变更属于规格级改动，
 * 需走 OpenSpec 变更）。
 */

function luaFixture(name: string): Buffer {
  return readFileSync(new URL(`./fixtures/admission-scripts/${name}`, import.meta.url));
}

describe('准入 Lua 脚本常量与库内正本夹具逐字一致', () => {
  it('RPM_SCRIPT 与夹具 rpm.lua 逐字节一致', () => {
    expect(Buffer.from(RPM_SCRIPT)).toEqual(luaFixture('rpm.lua'));
  });

  it('CONCURRENCY_SCRIPT 与夹具 concurrency.lua 逐字节一致', () => {
    expect(Buffer.from(CONCURRENCY_SCRIPT)).toEqual(luaFixture('concurrency.lua'));
  });

  it('CONCURRENCY_RENEW_SCRIPT 与夹具 concurrency-renew.lua 逐字节一致', () => {
    expect(Buffer.from(CONCURRENCY_RENEW_SCRIPT)).toEqual(luaFixture('concurrency-renew.lua'));
  });

  it('三个脚本保留铁律所需的原子步骤（清窗→计数→拒绝→写入；HEXISTS 守卫续约）', () => {
    expect(RPM_SCRIPT).toContain("redis.call('ZREMRANGEBYSCORE'");
    expect(RPM_SCRIPT).toContain("redis.call('ZCARD'");
    expect(RPM_SCRIPT).toContain("redis.call('ZADD'");
    expect(RPM_SCRIPT).toContain("redis.call('PEXPIRE'");
    expect(CONCURRENCY_SCRIPT).toContain("redis.call('HKEYS'");
    expect(CONCURRENCY_SCRIPT).toContain("redis.call('HLEN'");
    expect(CONCURRENCY_SCRIPT).toContain("redis.call('HSET'");
    expect(CONCURRENCY_RENEW_SCRIPT).toContain("redis.call('HEXISTS'");
  });
});
