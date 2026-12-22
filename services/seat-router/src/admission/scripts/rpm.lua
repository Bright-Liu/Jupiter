-- RPM 滑动窗口脚本（design.md §6「Redis 滑动窗口与并发租约」）。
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
