# JupiterIdentityUsageSkew

身份用量分布不均衡（P90/P50 比值超阈值，或近 7 天零使用身份数超阈值），出票顺序可能失效。

对应 Virgo §12.3 第 6 条：查出票顺序与储备分组，必要时调权重。

状态：blocked，承接 add-seat-pool-scheduling policy 组（E3/E8）与 complete-ledger-pipeline（per-identity 用量聚合），指标上线后自动生效。

## 排查

用量比值（提案表达式，指标上线后粘贴）：

    quantile(0.90, jupiter_identity_usage_tokens) / quantile(0.50, jupiter_identity_usage_tokens)

过渡期人工口径：经 ledger 查询接口（OPS 令牌）拉按身份的尝试统计，
对照调度侧出票顺序配置；命令模板见 deploy/k8s/monitoring/README.md。

## 处置

1. 核对出票顺序配置是否被改动（权重、分组）。
2. 检查储备分组与身份状态（是否有身份长期冷却/禁用拖偏分布）。
3. 必要时人工调权重并记录调整原因。
4. 待 E8 结论确认均衡闸语义后再做自动化处理。

## 阈值

阈值：P90/P50 > 3 或 7 天零使用身份数 > 50，均为初始值·待校准（来源 E8）。
