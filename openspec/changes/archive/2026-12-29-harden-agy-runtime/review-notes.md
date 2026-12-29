# 评审记录（2026-12-28）

- 评审方式：受用户委托代评（agy/台账/多模态域组），证据抽检 16 处全部与源码吻合。
- 结论：⚠️ 通过但需修 → P1×1（本 change 相关部分）已修复；P2 三条全部已修。

## P1 修订（已修复）

- P1 为「图像输入 400 语义收窄」：原 tasks 1.4 与 spec「图像输入翻译与明确拒绝」接受 http(s) URL，与 vendor `AcpPromptPart` image 块的 base64 语义（`services/agy-shell/src/vendor/types.ts:58`）错位，远程抓取还引入本 change 不打算承担的 SSRF 责任。落点：
  - `specs/agy-runtime/spec.md`：该 Requirement 正文与两个 Scenario 改写为仅接受 `data:image/(png|jpeg|webp|gif);base64,…`；远程 http(s) URL 一律 400 `image_input_unsupported`，message 注明抓取与 SSRF 防护由 add-multimodal-image-input 承接。
  - `tasks.md` 1.4：同步收窄，单测预期改为「合法 data URI 出块、远程 URL 与非法形态 400」。
  - `proposal.md` #20 行：微调消除「https 与白名单 data URI」的旧表述，与 spec 一致。

## P2 修订

- design D8 过时基线：已修。改为「非 draft 共 13 个（含 channel2 三个 model_dispatch 派发码，master f5d7022 登记）」，与 `shared/contracts/src/error-codes.ts` 现状核对一致。
- 工件生成步骤缺失：已修。tasks 1.4 与 2.1 补「运行 `npm run gen:artifacts`（shared/contracts）重新生成工件，禁止手改 schemas/ 与 data/」。
- tasks 1.2 反向条件难读：已修。改写为正向 `ok = !frozen && now >= cooldownUntil`。

## 实施放行

- 闸门已撤：proposal.md 与 tasks.md 的阻断引用块已替换为评审通过声明。
- BLOCKED-ON-USER/BLOCKED-ON-现场/烧额度与真实凭据项仍是硬门不得绕过：3.5 九江现场项（与 add-seat-dispatch 4.2/5.1 同轮）、2.6 无 docker 环境时的构建验证项，均不绕过。
- 真实外部调用一律 mock：单测不依赖真实 agy 二进制、真实上游模型与集群资源。
- 合并纪律照 proposal：本 change 是 agy-runtime 生产健壮性收口的立项 change，位于 add-seat-dispatch 链上游。契约错误码/指标登记（1.4/2.1 的 shared/contracts 与 seat-router 同步）先合，agy-shell 与 seat-agent 代码随后，`deploy/k8s/seat-agent.yaml` 注释与 add-seat-dispatch 4.3/4.4 同文件串行；与 complete-ledger-pipeline 在 `services/agy-shell/src/server.ts`、`ledger-sink.ts` 串行，后合并方 rebase 并复跑 3.1（tasks 3.7）。
