# 评审记录（2026-12-28）

## 评审方式与结论

- 评审方式：受用户委托代评（deploy 域组）；证据抽检十余处全部命中。
- 结论：✅ 直接通过。本 change 四工件（proposal/design/tasks/两个 spec delta）未做任何修订。
- P2 两条作为记录项留痕（见下），不改四工件。
- 本文档与 proposal/tasks 顶部的「立项评审通过（2026-12-28）」声明共同构成本次评审的放行记录；本目录无 P1 修订项，声明中「完成 P1 修订」对本 change 指 P1 集为空。

## 证据抽检结论（全部命中）

- `services/agy-shell/Dockerfile` 57-58 行 fixtures COPY 与 `services/seat-router/Dockerfile` 运行层整树拷 `shared/contracts`、`shared/admission`：与 proposal A1/A2 描述一致。
- `deploy/docker/web-console.Dockerfile` 35 行 `FROM deps AS build` 阶段别名引用、`deploy/scripts/buildx-push.sh` 41/43 行 `${2:-}` 单位置参数判断：与 A3/A4 前提一致。
- deploy/k8s/ 目录 PodDisruptionBudget 计数为 0、`deploy/k8s/seat-ledger.yaml` 无 startupProbe、`services/seat-ledger/src/server.ts` 38/68 行先 `runMigrations` 后 `listen`：与 B1/B2 动机一致。
- 根 `README.md` 20-35 行 POC 期目录树（含 35 行「shared/（暂空）」）、`services/seat-router/README.md:323` 他人机器绝对 `cd`、`pocs/03-agy-shell/evidence/test-output.txt:4` 脱敏行含用户名字面量：与 C1/C2 一致。
- `services/seat-router/package.json` 22 行直接依赖 `ipaddr.js`、`services/seat-ledger/src/routes/health.ts` 42 行 `/metrics` 经 preHandler Bearer 守卫：与 C4 及抓取鉴权前提一致。

## P2 记录项（留痕，不修改工件）

- kaixin 清理判据双口径：tasks 3.2 与 design 的验收用两条 grep，即具体口径 `/Users/ka[x]in/00[.]github-private` 与通用口径 `/Users/[A-Za-z0-9._-]+/00[.]github-private`。实测抽检发现：字符类 `[x]in` 与原串 `kaixin`（k-a-i-x-i-n）错位一位，具体口径实际匹配的是不存在的 `kaxin`，在本机（macOS BSD grep 与 git grep 同样复现）恒为空输出，属死判据；design 中「该正则能匹配待清理原串」的断言不成立。通用口径正常，实测命中 7 个文件 8 处。实施任务 3.2 时必须以通用口径为准，并额外人工核对 `pocs/03-agy-shell/evidence/test-output.txt:4`：该行是「路径脱敏：原机器用户主目录 → ~」形式的脱敏注记（原串含他人机器用户主目录字面量，实施后已同形式改写），不带 `/00.github-private` 后缀，通用口径也匹配不到，两条 grep 全绿仍有漏网可能。两条 grep 的结果都要在实施报告留痕。
- README 并行更新合并顺序：本 change、add-observability-stack、harden-egress-network 都要改 `deploy/k8s/README.md`（本 change 另有根 `README.md`）。建议按 delivery-baseline → add-observability-stack → harden-egress-network 串行合并，后合并方 rebase 后复跑各自验证并核对前序小节未被覆盖。

## 实施放行

- 闸门已撤：proposal 与 tasks 顶部声明替换为「立项评审通过（2026-12-28，受用户委托代评）」。
- 硬门不变：镜像构建与推送、`docker buildx imagetools inspect` 联网取 digest、`kubectl apply --dry-run=server`、九江集群 apply 均为批准后的实施/真机项；C5 补测仍后置于 add-seat-dispatch 与 complete-capacity-runtime 合入 master；真实外部调用一律 mock。
