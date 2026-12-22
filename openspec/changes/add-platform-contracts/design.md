## Context

2026-12-22 并行拆分决定：Wave 1 的四个后端 change 与管理控制台 change 同时开工，共享契约先冻结才能放开并行。契约来源都是已定稿工件：生产设计篇 §6.2（七态）、§12.2（台账五字段组与指标表）、E6 关联头结论（New API 上游响应 `X-Oneapi-Request-Id` 落入 `logs.upstream_request_id`），以及 add-platform-foundation 已实现的错误类型与管理路由（其 SDD Task 1、Task 4）。

仓库根已有预留的 `shared/` 空目录，契约包落 `shared/contracts/`，不新造 `packages/` 层级。

## Goals / Non-Goals

**Goals:**

- 建立 `shared/contracts/` 单一来源，独立类型检查与测试通过。
- 每个契约条目可追溯到来源（设计篇章节或已实现代码）。
- 与 seat-router 已实现部分建立一致性校验。
- 为各并行 change 提供可直接引用的依赖清单。

**Non-Goals:**

- 不改服务代码；服务接入在各服务自己的 change。
- 不建台账数据库结构（add-seat-ledger 的迁移以本包 schema 为参照）。
- 不做契约注册中心或运行时校验服务。

## Decisions

### D1: workspace 源码包，不发布 registry

contracts 以 npm workspaces 包存在，消费方经 workspace 依赖接入。理由：全部消费方都是 Node 22 + TypeScript 的同仓代码，发布私有包引入版本管理成本；破坏性变更纪律用 OpenSpec 变更评审代替 semver。contracts 提供 tsc 构建产物（`dist/` + d.ts），Vitest 与 tsx 场景直接解析源码。

初始 workspaces 只纳入 `shared/*` 与 `web/*`。`services/*` 不进初始 workspaces，避免干扰 add-platform-foundation 正在执行的 SDD（其 npm 依赖安装行为不变）；各服务接入在各自 change 内做。

### D2: Zod schema 为准，类型由 z.infer 派生

与 seat-router 技术选型一致。schema 同时是运行时校验器与类型来源，避免类型与校验两处维护。

### D3: 契约清单与来源映射

| 契约条目 | 来源 |
| :--- | :--- |
| 错误码目录 | seat-router 已实现错误类型（SDD Task 1 产物）；后续通道预留码标 draft |
| 台账事件 schema | 生产设计篇 §12.2 五字段组表 |
| 关联 ID 约定 | add-platform-foundation specs/caller-access 与任务 5.1；E6 结论 |
| 指标命名约定 | 生产设计篇 §12.2 指标表 + platform-operations 可观测需求 |
| 缓存键与七态枚举 | 生产设计篇 §6.2 七态状态机 |
| 管理 API OpenAPI | seat-router 管理路由（SDD Task 4 产物） |

### D4: 管理 API OpenAPI 的时序

OpenAPI 以已实现路由为准编写。若 add-platform-foundation 的 SDD Task 4 未完成，本 change 的 OpenAPI 任务标 blocked，其余任务不受影响；blocked 状态记入验证报告，不用推测的路由冒充实现。

### D5: 不进 contracts 的内容

调度参数（`daily_cap`、槽位阈值）、熔断参数、告警阈值是各服务配置，不是跨服务契约。数据库名、Redis 键前缀等部署配置同理，只有键的**格式**契约进本包。

## Risks / Trade-offs

- contracts 范围扩大会变成并行瓶颈：只冻结 Wave 1 必需的六类条目，后续条目按需增补。
- seat-router 错误类型与本包存在漂移窗口：一致性校验测试兜底，服务接线时统一。
- 台账 schema 先于台账库落地：add-seat-ledger 若在实现中发现字段调整需求，走 contracts 的变更评审，不以服务内私有 schema 绕过。

## Open Questions

无。全部条目来源已定稿。
