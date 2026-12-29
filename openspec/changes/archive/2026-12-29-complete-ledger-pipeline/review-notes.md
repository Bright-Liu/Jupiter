# 评审记录（2026-12-28）

- 评审方式：受用户委托代评（agy/台账/多模态域组），证据抽检 16 处全部与源码吻合。
- 结论：⚠️ 通过但需修 → P1×1（本 change 相关部分）已修复；P2 两条全部已修。

## P1 修订（已修复）

- P1 为「error_class 词表方案错位」：原 design D8 与 tasks 1.1/1.2 把词表当作 ingest 校验器（schema 层枚举与 `^upstream_status_\d{3}$` 正则拒收），与 `shared/contracts/src/ledger-event.ts:65` `error_class` 自由字符串（`z.string().min(1).nullable()`）现状冲突；draft 预置映射里的 `channel_frozen_by_tos` 实际不存在，正确码是 `channel_frozen`。落点：
  - `design.md` D8 重写：ingest 保持自由字符串不枚举拒收，词表仅作「分类桶映射」供聚合/告警；补列生产端实际形态（agy-shell `src/errors.ts:49-62` 产出 rate_limit/tos_violation/auth/identity_cooldown/channel_frozen/client_disconnected/other；assistant-adapter `src/errors.ts:65-71` 产出 upstream_status_*/upstream_body/identity_unavailable/invalid_request）；`channel_frozen_by_tos` 更正为 `channel_frozen`；黄金向量改为覆盖「词表→分类桶」映射而非「词表接受/拒绝」。
  - `tasks.md` 1.1：改写为「词表→分类桶」映射任务，按生产端实际形态登记。
  - `tasks.md` 1.2：补「信封与事件 schema 对 error_class 保持自由字符串、不在 ingest 层拒收」，验证项同步。

## P2 修订

- 413 与 `invalid_parameter` 错位：已修。design D1 与 tasks 1.3/1.7 定死：批条数超限走路由层 400 `invalid_parameter`；请求体超 bodyLimit 的 413 保留框架响应（不收敛改写），本地文案在 `deploy/k8s/README.md` 的 ingest 段说明（tasks 5.5 补该说明项）。ledger-api.yaml 相关描述同步进 tasks 1.3 的登记要求。
- tasks 2.7 rebase 清单缺 `add-multimodal-image-input`：已修。补「双方共改 `shared/contracts/src/ledger-event.ts` 的缺失用量联合与 `modality_counts`、`metrics.ts`：先合方知会后合方，后合方 rebase 并重跑 `npm run gen:artifacts`」。

## 实施放行

- 闸门已撤：proposal.md 与 tasks.md 的阻断引用块已替换为评审通过声明。
- BLOCKED-ON-USER/BLOCKED-ON-现场/烧额度与真实凭据项仍是硬门不得绕过：组 5 九江验收全部保持 DEFERRED，真实 PG 集成、网络策略生效、通道二烧额度冒烟未经用户批准不执行。
- 真实外部调用一律 mock：单测用 fake pool/fake fetch/fake runner，本地不连真实 PostgreSQL 与集群。
- 合并纪律照 proposal：本 change 在台账管道链中是底座 change——阶段一（shared/contracts 词表与信封、seat-ledger 端点、ledger-client 拆分）优先合入；阶段二（三生产端接线与 deploy 清单）rebase `harden-agy-runtime`、`add-ge-credential-refresh`、`add-adapter-tool-simulation`、`add-multimodal-image-input` 后最后合入；与 `add-seat-dispatch` 在 `deploy/k8s/seat-agent.yaml` 清单互相 rebase。
