# Spec Delta

## ADDED Requirements

### Requirement: 多副本工作负载中断预算

仓库 MUST 为每个 replicas 大于等于 2 的工作负载提供 `policy/v1` 的 PodDisruptionBudget，其选择器 MUST 与 Deployment 的 Pod 标签一致。本 change 立项时双副本工作负载为 seat-router、assistant-adapter、web-console，三者 MUST 统一配置 `minAvailable: 1`，使节点 drain 等自愿中断一次最多驱逐一个 Pod，维护期间至少保留一个可用副本；PDB MUST 与对应 Deployment 模板在同一 yaml 文件交付。单副本且以 Recreate 策略启动迁移的 seat-ledger MUST NOT 配置阻断驱逐的 PDB，其中断取舍与维护窗口操作步骤 MUST 在 `deploy/k8s/README.md` 说明。

#### Scenario: 三个 PDB 随模板交付并被集群接受

- **WHEN** 检查 `deploy/k8s/` 清单并在有集群条件时执行 `kubectl apply --dry-run=server`
- **THEN** seat-router、assistant-adapter、web-console 各有一个 `minAvailable: 1` 的 PDB，selector 与各自 Deployment 的 `app.kubernetes.io/name` 标签一致，server dry-run 接受为真机验证项

#### Scenario: 单副本 seat-ledger 不被套阻断式 PDB

- **WHEN** 检查 `deploy/k8s/seat-ledger.yaml` 与 `deploy/k8s/README.md`
- **THEN** 该文件不含 PodDisruptionBudget，README 说明节点 drain 时单副本会经历 Recreate 中断、启动重跑幂等迁移，以及维护窗口内先确认无在途台账写入的操作顺序

### Requirement: seat-ledger 慢启动探针

seat-ledger Deployment MUST 配置 startupProbe，以 `httpGet` 探测源码中真实存在的 `GET /health/live`（恒返回 200、不触库），配置 `periodSeconds: 10` 与 `failureThreshold: 30`，给出至少 300 秒启动预算以覆盖启动时自动执行的数据库迁移窗口。startupProbe 成功前 kubelet MUST NOT 并发执行 liveness 与 readiness 探针；startupProbe 成功后既有 `/health/live` liveness 与 `/health/ready` readiness 接管。超过预算进程仍未监听时 startupProbe 失败并触发容器重启。

#### Scenario: 迁移期间容器不被 liveness 误杀

- **WHEN** `runMigrations` 执行超过原 liveness 约 30-40 秒的杀容器宽限，但在 300 秒内完成并开始监听
- **THEN** startupProbe 成功前 liveness 不产生失败计数，容器不被重启；startupProbe 成功后 readiness 依据 `/health/ready` 的 SELECT 1 与迁移状态决定是否接收流量

#### Scenario: 探针路径与 schema 真实有效

- **WHEN** 对照 `services/seat-ledger/src/routes/health.ts` 核对路径，并对清单执行 kubectl dry-run
- **THEN** `/health/live` 是存在的 GET 路由，startupProbe 字段通过 `kubectl apply --dry-run=client` 校验；`--dry-run=server` 与真实迁移抽验标注为九江真机项

### Requirement: 基础镜像摘要固定与来源可追溯

全部 Dockerfile 引用上游镜像的 `FROM` 行 MUST 以 `<name>:<tag>@sha256:<digest>` 钉住多架构清单摘要，覆盖 `node:22-bookworm-slim`、`node:22-slim`、`debian:bookworm-slim`、`nginxinc/nginx-unprivileged:stable-alpine` 的全部上游引用；阶段别名 FROM（如 `FROM deps AS build`）保持不钉。digest MUST 在实施时以 `docker buildx imagetools inspect <name>:<tag>` 输出顶部 Digest（sha256 加 64 位十六进制）取值，并记录日期与上游 tag；同一 tag 在多阶段、多文件 MUST 复用同一 digest。digest 更新方式（人工或未来 robot 定期重跑取值命令）MUST 在 design 留痕，且 MUST NOT 引入新运行时依赖。

#### Scenario: 所有上游 FROM 行携带摘要

- **WHEN** 对六个 Dockerfile 执行 `grep -hE '^FROM (node:|debian:|nginxinc/)'`
- **THEN** 每个上游引用行都包含 `@sha256:` 与 64 位十六进制摘要，不存在遗漏摘要的浮动 tag；阶段别名 FROM 不被误钉

#### Scenario: 摘要可追溯到上游 tag

- **WHEN** 按记录的四个上游引用与 digest 执行 `docker buildx imagetools inspect <ref>@sha256:<digest>`
- **THEN** 摘要解析成功且 Name 与记录的上游 tag 一致，验证报告包含四个 digest 与取值日期；联网取值与实际构建为用户批准后的实施项
