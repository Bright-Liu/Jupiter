-- 并发租约续期脚本（design.md §6：请求期间每 60 秒续期）。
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
