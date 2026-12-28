# JupiterGeTokenRefreshFailing

GE 令牌自动刷新失败或剩余有效期不足 10 分钟，通道一即将/已经出现 401 风暴。

来源：design D7 补充基础设施规则（两分支：刷新失败计数与剩余有效期）。

状态：blocked，承接 add-ge-credential-refresh（指标名以该 change 契约登记为准），指标上线后自动生效。

## 排查

看令牌状态（提案表达式，指标上线后粘贴）：

    increase(jupiter_ge_token_refresh_failures_total[15m])
    jupiter_ge_token_expires_in_seconds

过渡期人工口径（当前静态令牌试点）：

    kubectl -n <NAMESPACE> logs deploy/assistant-adapter --tail=100 | grep -i attempt
    台账 error_class=upstream_status_401 出现即视为令牌过期（README 试点限制第 1 条）

## 处置

1. 立即手工续期：更新 Secret 的 GE_BEARER_TOKEN 后 apply，再 rollout restart deploy/assistant-adapter（期望输出 deployment.apps/assistant-adapter restarted；只 apply 不 restart 不生效）。
2. 确认恢复：发起一次测试对话返回 200。
3. 排查自动刷新失败原因（凭证过期、权限、网络），转 add-ge-credential-refresh。
4. 通报 New API 管理员期间通道一可能间歇 502。

## 阈值

阈值：剩余有效期 < 600s（1h 有效期、50 分钟刷新点）为初始值·待校准；刷新失败 > 0 即报。
