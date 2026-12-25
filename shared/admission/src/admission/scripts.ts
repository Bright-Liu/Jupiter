/**
 * 准入 Lua 脚本常量（design.md §6「Redis 滑动窗口与并发租约」）。
 *
 * 本文件是运行时正本（自 seat-router 服务原 src/admission 下三个 .lua 脚本文件逐字内联，
 * test/lua-scripts.test.ts 用库内正本夹具 test/fixtures/admission-scripts/*.lua 逐字节
 * 比对防转写漂移；夹具内容取自提交 74369f8——最初的锚定提交 cbe6052 因 rebase 已不在
 * 历史中，夹具是其内容的固化替代，改脚本语义时先更新夹具并走 OpenSpec 变更）：
 * - RPM_SCRIPT   ← scripts/rpm.lua（RPM 滑动窗口，注册为 rpmConsume）
 * - CONCURRENCY_SCRIPT   ← scripts/concurrency.lua（并发租约准入，注册为 concurrencyAcquire）
 * - CONCURRENCY_RENEW_SCRIPT ← scripts/concurrency-renew.lua（租约续期，注册为 concurrencyRenew）
 *
 * 内联裁定：tsc build 只编译 src/**.ts，不复制 .lua；原「构建镜像时同步拷贝 scripts 目录」
 * 的部署约束随内联一并消除（Dockerfile 相应步骤由后续任务清理）。
 */

/** RPM 滑动窗口脚本：ZREMRANGEBYSCORE 清窗 → ZCARD → 超限拒绝 → ZADD + PEXPIRE。 */
export const RPM_SCRIPT = `-- RPM 滑动窗口脚本（design.md §6「Redis 滑动窗口与并发租约」）。
-- 调用方（src/admission/redis.ts 注册为 rpmConsume）：
--   KEYS[1] = seat:rpm:{callerId}（ZSET，member 为请求唯一 ID，score 为毫秒时间）
--   ARGV[1] = 当前毫秒时间   ARGV[2] = 窗口宽度（毫秒，60 秒）
--   ARGV[3] = RPM 上限       ARGV[4] = 请求唯一 ID（member）
-- 返回 { allowed(1/0), retry_after_seconds }，全部步骤单脚本原子执行。

local key = KEYS[1]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]

-- 1. 清理窗口外成员：score 早于（now - window）的请求已滑出 60 秒窗口。
redis.call('ZREMRANGEBYSCORE', key, '-inf', now - window)

-- 2. 统计当前窗口内请求数。
local count = redis.call('ZCARD', key)

-- 3. 超限：拒绝且不写入，返回最早成员距窗口释放的秒数作为 Retry-After。
if count >= limit then
  local earliest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local retry_ms = window
  if earliest[2] ~= nil then
    retry_ms = tonumber(earliest[2]) + window - now
  end
  local retry_after = math.ceil(retry_ms / 1000)
  if retry_after < 1 then
    retry_after = 1
  end
  return {0, retry_after}
end

-- 4. 未超限：写入本次请求并按窗口宽度设置键 TTL，避免长期不活跃的 caller 残留空键。
redis.call('ZADD', key, now, member)
redis.call('PEXPIRE', key, window)
return {1, 0}
`;

/** 并发租约准入脚本：HKEYS 清理过期 field → HLEN → 超限拒绝 → HSET + PEXPIRE。 */
export const CONCURRENCY_SCRIPT = `-- 并发租约准入脚本（design.md §6「Redis 滑动窗口与并发租约」）。
-- 调用方（src/admission/redis.ts 注册为 concurrencyAcquire）：
--   KEYS[1] = seat:conc:{callerId}（HASH，field 为服务端内部生成的 leaseId，value 为过期毫秒时间）
--   ARGV[1] = 当前毫秒时间   ARGV[2] = 租约 TTL（毫秒，默认 15 分钟，测试注入短 TTL）
--   ARGV[3] = 并发上限       ARGV[4] = 租约 ID（field，服务端内部生成，绝不用客户端可控输入）
-- 返回 { allowed(1/0), retry_after_seconds }，全部步骤单脚本原子执行。

local key = KEYS[1]
local now = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local lease = ARGV[4]

-- 1. 清理过期租约：value 是过期毫秒时间，早于等于 now 的 field 已无主
--    （持锁进程崩溃未 HDEL 的残留），design §6：进程崩溃时租约最迟在 TTL 后被下一次准入清理。
--    同时记录存活租约里最早的过期时间，供拒绝路径计算 Retry-After。
local fields = redis.call('HKEYS', key)
local earliest = nil
for _, field in ipairs(fields) do
  local expireAt = tonumber(redis.call('HGET', key, field))
  if expireAt ~= nil and expireAt <= now then
    redis.call('HDEL', key, field)
  elseif earliest == nil or expireAt < earliest then
    earliest = expireAt
  end
end

-- 2. 统计清理后的有效租约数。
local count = redis.call('HLEN', key)

-- 3. 超限：拒绝且不写入，返回最早过期租约距释放的秒数作为 Retry-After（下限 1）。
if count >= limit then
  local retry_ms = ttl
  if earliest ~= nil then
    retry_ms = earliest - now
  end
  local retry_after = math.ceil(retry_ms / 1000)
  if retry_after < 1 then
    retry_after = 1
  end
  return {0, retry_after}
end

-- 4. 未超限：写入租约（value = 过期毫秒时间），并按 TTL 刷新键级过期。
--    键级 TTL 恒不小于任一 field 的剩余有效期（续期脚本同步刷新），长期不活跃的 caller
--    不会残留空 hash。
redis.call('HSET', key, lease, now + ttl)
redis.call('PEXPIRE', key, ttl)
return {1, 0}
`;

/** 并发租约续期脚本：HEXISTS 守卫——release 之后的续约绝不复活租约。 */
export const CONCURRENCY_RENEW_SCRIPT = `-- 并发租约续期脚本（design.md §6：请求期间每 60 秒续期）。
-- 调用方（src/admission/redis.ts 注册为 concurrencyRenew）：
--   KEYS[1] = seat:conc:{callerId}
--   ARGV[1] = 租约 ID（field）  ARGV[2] = 新的过期毫秒时间  ARGV[3] = 键级 TTL（毫秒）
-- 返回 1 = 续期成功；0 = 租约已不存在（已被 HDEL 释放）。
-- HEXISTS 先行保证原子性：release 之后的续期绝不复活租约（幂等释放的另一半）。

if redis.call('HEXISTS', KEYS[1], ARGV[1]) == 1 then
  redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
  redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[3]))
  return 1
end
return 0
`;
