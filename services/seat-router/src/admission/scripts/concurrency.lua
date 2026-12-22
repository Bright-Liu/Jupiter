-- 并发租约准入脚本（design.md §6「Redis 滑动窗口与并发租约」）。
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
