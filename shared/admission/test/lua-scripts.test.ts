import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { CONCURRENCY_RENEW_SCRIPT, CONCURRENCY_SCRIPT, RPM_SCRIPT } from '@jupiter/admission';

/**
 * Lua 脚本内联防漂移测试。
 *
 * 三个脚本常量是 services/seat-router/src/admission/scripts/ 下三个 .lua 文件的逐字内联
 * （本任务删除了 .lua 正本，内容内联进 src/admission/scripts.ts）。为防转写漂移，这里用
 * git show 读取内联前的历史版本（Task 3 完成提交 cbe6052，该提交里 .lua 文件仍存在），
 * 与导出常量逐字节比对，把常量钉死在历史正本上。
 *
 * 若未来有意修改脚本内容：先在本测试更新锚定提交为新正本提交，并在 commit message
 * 说明脚本语义变更（Redis 端原子语义变更属于规格级改动，需走 OpenSpec 变更）。
 */

/** 内联锚定提交：Task 3 之后的最后一个 .lua 正本提交（Task 4 删除 .lua 前的状态）。 */
const LUA_SOURCE_COMMIT = 'cbe6052';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

function luaFromHistory(path: string): string {
  return execFileSync('git', ['show', `${LUA_SOURCE_COMMIT}:${path}`], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
}

describe('准入 Lua 脚本常量与历史 .lua 正本逐字一致', () => {
  it(`RPM_SCRIPT 与 ${LUA_SOURCE_COMMIT} 的 scripts/rpm.lua 逐字节一致`, () => {
    expect(RPM_SCRIPT).toBe(luaFromHistory('services/seat-router/src/admission/scripts/rpm.lua'));
  });

  it(`CONCURRENCY_SCRIPT 与 ${LUA_SOURCE_COMMIT} 的 scripts/concurrency.lua 逐字节一致`, () => {
    expect(CONCURRENCY_SCRIPT).toBe(
      luaFromHistory('services/seat-router/src/admission/scripts/concurrency.lua'),
    );
  });

  it(`CONCURRENCY_RENEW_SCRIPT 与 ${LUA_SOURCE_COMMIT} 的 scripts/concurrency-renew.lua 逐字节一致`, () => {
    expect(CONCURRENCY_RENEW_SCRIPT).toBe(
      luaFromHistory('services/seat-router/src/admission/scripts/concurrency-renew.lua'),
    );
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
