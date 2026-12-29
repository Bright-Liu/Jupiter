# 评审记录（2026-12-28）

- 评审方式：受用户委托代评（agy/台账/多模态域组），证据抽检 16 处全部与源码吻合。
- 结论：⚠️ 通过但需修 → P1×1（本 change 相关部分）已修复，主体落点在 harden-agy-runtime 侧，本 change 完成核对与一致性修订；P2 无本 change 独立条目。

## P1 修订（本 change 相关部分已修复）

- P1 为「图像输入 400 语义收窄」，另一半由 harden-agy-runtime 侧修复（其 tasks 1.4 与 spec 已收窄为仅 data URI、远程 URL 400）。本 change 核对依赖描述并对齐 400 reason/码归属：
  - `design.md` D3：依赖描述改为「harden 1.4 已收窄为仅 data URI、远程 URL 一律 400；本 change 在其上承接远程 URL 抓取 + SSRF 防护与多图」。
  - `design.md` D4 deny 模式：原文「返回 400 `remote_url_disabled`」把 reason 误写作错误码本体，已定死为 400 `image_input_unsupported`（reason `remote_url_disabled`，reason 与文案归本 change；码由 harden 登记并镜像 seat-router）。
  - `tasks.md` 1.1 与任务顺序约束：同步该依赖描述与归属。
  - `specs/multimodal-input/spec.md`：核对后原文已一致（远程 URL 默认拒绝、同一错误码加原因 `remote_url_disabled`），未改动。
  - `proposal.md`：核对后「远程 URL 返回 400 `image_input_unsupported`（原因 `remote_url_disabled`）」已一致，未改动。

## P2 修订

- 无本 change 独立 P2 条目。与 harden-agy-runtime / complete-ledger-pipeline / add-seat-dispatch 的同文件串行已在 design Risks 与 tasks 4.5 登记，本次评审维持原样；台账字段与指标与 complete-ledger-pipeline 的共改面已由该 change tasks 2.7 补记，本 change 侧无需重复。

## 实施放行

- 闸门已撤：proposal.md 与 tasks.md 的阻断引用块已替换为评审通过声明。
- BLOCKED-ON-USER/E8/现场硬门不绕过：任务组 0 的真实探针（0.3）需用户单次书面批准；任务组 5 真机多图、探针复验与计量核对全部 BLOCKED-ON-E8/用户，搭 add-seat-dispatch 现场窗口，不单独烧额度。
- 真实外部调用一律 mock：单测与集成用 fake-agy、注入 DNS、本地 http server 与 fetch stub，不发真实外网请求。
- 合并纪律照 proposal：本 change 在 harden-agy-runtime/add-seat-dispatch 链中位于 harden 之后——任务组 2 MUST 等 harden 1.4（错误码登记、seat-router 同步、仅 data URI 单图翻译）合入 main 并 rebase 后开始；真机窗口挂 add-seat-dispatch 现场轮次；与 complete-ledger-pipeline 共改 `shared/contracts/src/ledger-event.ts` 与 `metrics.ts`，先合方知会后合方，后合方 rebase 并重跑 `npm run gen:artifacts`。
