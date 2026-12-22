## Why

坐席平台需要同时对接多个 New API 实例。各实例的员工令牌、额度、价格与账单由 New API 管理，坐席平台仍必须识别调用方、限制模型范围与请求速率，并保证单个实例泄露或异常时可以独立停用。

当前仓库只有单坐席 POC，没有生产服务骨架、持久化模型、接入方鉴权、审计与健康检查。后续坐席调度、台账和容量管理都依赖这些基础能力。

## What Changes

- 新增 `caller_id` 接入方模型。每个 New API 实例对应一个独立接入方，不是员工账号。
- 新增接入方 APIKey 的创建、轮换、吊销与停用能力。数据库只保存密钥哈希，明文只在创建和轮换时展示一次。
- 新增 Bearer APIKey 鉴权、通道与模型授权、来源 IP 白名单、RPM 与并发回合限制。
- 鉴权、模型授权和限流在坐席选择之前完成。拒绝响应使用明确的 401、403、429 状态码，429 携带 `Retry-After`。
- 新增逻辑请求关联 ID。每个请求返回 `X-Oneapi-Request-Id`，供 New API 写入 `upstream_request_id`；内部 `attempt_id` 留给后续坐席尝试台账。
- 新增接入方与密钥管理 API、管理操作审计、健康检查和基础配置。管理界面移至独立 change `add-admin-console`（2026-12-22 并行拆分决定，mock 先行）；本 change 的管理 API 是控制台接入方页的接线目标。
- 新增 PostgreSQL 迁移与 Redis 限流状态约定。可以与 New API 共用 PostgreSQL 实例，但使用独立数据库或 schema，不读写 New API 表。
- 提供「接入方与 APIKey」管理页的最小可用版本的任务移至 `add-admin-console`，覆盖原型中的实例列表、创建、轮换、停用和接入说明。

不在本 change 内：

- 员工账号、员工令牌、员工额度、模型价格、扣费、账单、部门分摊和月结。
- 坐席身份池、agy 进程调度、会话粘滞、用完判据、熔断与容量自动调整。
- 完整的管理员组织、单点登录和细粒度 RBAC。一期使用独立管理员凭证，只区分管理调用与运维只读健康检查。
- New API 的部署、升级、数据库备份和前端构建。

## Capabilities

### New Capabilities

- `caller-access`: 多 New API 实例的接入方登记、APIKey 生命周期、模型授权、网络与速率限制、请求关联和隔离。
- `platform-operations`: 平台基础配置、数据库迁移、管理操作审计、健康检查。

### Modified Capabilities

无。当前没有已归档的 OpenSpec 主规格。

## Impact

- 新增生产服务目录与测试体系，建议先落在 `services/seat-router/`，并沉淀可被 `assistant-adapter` 复用的接入鉴权模块。
- 新增 PostgreSQL 表：接入方、APIKey、模型授权、接入方限流配置和管理审计。具体表结构在 design.md 定义。
- 使用 Redis 保存 RPM 计数、并发占用和限流锁；Redis 不可用时，新请求 fail closed，避免绕过共享池保护。
- 管理 API 使用独立管理员凭证，不复用接入方 APIKey，也不使用 New API 员工令牌。
- 与现成 New API 的联调范围限于渠道密钥、模型清单、错误码和 `upstream_request_id` 关联验证，对应设计篇 E6 的一部分。
- 技术选型：Node.js 22、TypeScript、Fastify、PostgreSQL 与 Redis，便于复用 POC 03 的 ACP 类型与模块。本机 Node 26 仅用于开发与测试，运行镜像固定 Node 22 LTS。
- E6 的真实 New API 联调属于外部环境验收，需要现场实例、管理员配合与测试渠道。代码与自动化测试完成不代表该项已验收；缺少现场环境时在验证报告中列为阻塞项，不通过伪造联调结果关闭任务。
