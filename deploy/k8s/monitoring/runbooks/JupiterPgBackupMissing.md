# JupiterPgBackupMissing

本文件不是活动告警，是备份缺失的风险登记：试点环境 in-cluster PG/Redis 没有备份机制，也没有备份指标可监控。

来源：design D7 末行（JupiterPgBackupMissing 本期不落地为规则，仅以 runbook 占位登记；S13）。

状态：非活动告警，无规则文件对应表达式；不写无指标的假规则。生产前必须由部署 change 引入备份机制与备份指标，届时本文件改写为真实 runbook。

## 排查

当前事实（试点形态，README 明示）：

- postgres-redis-incluster.yaml 为单副本 StatefulSet + PVC，无备份。
- 无 jupiter_pg_backup_last_success_timestamp_seconds 一类序列，
  Prometheus 里不存在备份状态可查。

过渡期人工兜底（可选）：用 kubectl exec + pg_dump 导出逻辑备份，
落到运维机归档；Redis 侧接受快照丢失窗口（限流/租约可重建）。

## 处置

1. 接受试点风险：数据丢失窗口 = PVC 生命周期（节点盘损坏即全丢）。
2. 重要变更（迁移、批量导入）前手工 pg_dump 一份留档。
3. 生产上线前由部署 change 交付：备份 Job/工具、备份指标、恢复演练。
4. 备份指标上线后，把本文件改写为含 PromQL 与恢复步骤的真实 runbook。

## 阈值

阈值：无（无指标、无规则；规划口径为备份成功时间距当前 > 24h 告警，供生产 change 采纳）。
