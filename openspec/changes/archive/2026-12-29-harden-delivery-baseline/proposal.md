# Proposal

> ✅ **立项评审通过（2026-12-28，受用户委托代评）**：四工件经独立评审并完成 P1 修订（结论见本目录 review-notes.md）。实施放行：巡检自动化/子代理可创建 worktree 实施本 change，但必须遵守——任务内 BLOCKED-ON-USER/BLOCKED-ON-现场/真机 apply 与用户凭证项仍是硬门不得绕过；真实外部调用一律 mock；同文件串行合并纪律照 proposal 执行；绝不 git push。

## Why

2026-12-25 全仓评审 P1-D 组（#35-36）与 P3 工程卫生/部署项要求收口交付基线。立项时已逐条复核当前 master：

1. 镜像卫生：agy-shell 生产镜像仍 COPY `fixtures`（Dockerfile 约 57-58 行）；seat-router 运行层从 build 阶段整树拷 shared 两包（约 53-54 行），devDependencies 随树泄漏；六个 Dockerfile 引用上游镜像的 24 个 FROM 行（另有 web-console 的 `FROM deps AS build` 为阶段内引用，无需钉版）全用浮动 tag，未钉 digest；`buildx-push.sh` 不查脏工作区，而 tag 仅取 HEAD 短 sha，脏树产物无法对应确定内容。
2. k8s 韧性：seat-router、assistant-adapter、web-console 均 `replicas: 2` 但全目录无 PodDisruptionBudget，drain 时可能同时被逐；seat-ledger 先 `runMigrations` 后 `listen`（`src/server.ts` 38、68 行），只有 initialDelay 10 秒的 liveness/readiness，迁移超约 30-40 秒即遭误杀，无 startupProbe。
3. 工程卫生：根 README 20-35 行目录树停在 POC 期（称 shared 暂空，漏列 services/web/deploy/openspec/scripts）；`git grep` 实测 8 个跟踪文本含他人机器绝对路径前缀（6 篇 superpowers 计划、seat-router README 一条现行 cd、pocs 证据 txt 一条脱敏注记）；全仓无 lint 配置与根 `npm run lint`；seat-router 直接依赖 `ipaddr.js`（package.json 22 行）在 src/test 零 import，锁文件仍保留；dispatch/identity/capacity-routes 关键分支缺快速单测。

## What Changes

- **A. 镜像与构建卫生**
  - A1：删除 agy-shell 生产镜像中的 `COPY services/agy-shell/fixtures ./fixtures`；测试夹具只留在源码树供宿主机 vitest/process 测试使用。已核实五个测试文件用 `path.join(HERE, '..', '..', 'fixtures', 'fake-agy.mjs')` 解析，Dockerfile 内冒烟不引用该目录，集群侧 `AGY_AGENT_AGY_BIN` 指向内置真实 agy。
  - A2：seat-router 运行层对齐 assistant-adapter/seat-ledger 已验证的 `runtime-deps` 模式：shared 包改从生产依赖阶段取剪枝后的包根（package.json + dist + 生产 node_modules），不再从 build 阶段整树拷贝。锁文件现状经核实与任务书前提不同：根 `package-lock.json` 只覆盖 workspaces（`shared/*`、`web/*`），五个 service 各有独立锁文件，`shared/contracts`、`shared/admission` 无独立锁；本项把这两个 shared 包在 Docker 构建中的裸 `npm install` 改为根锁驱动的 `npm ci --workspace`（web-console.Dockerfile 已有先例），并同步 dockerignore 白名单。
  - A3：全部 Dockerfile 中引用上游镜像的 24 个 FROM 行钉 `name:tag@sha256:<digest>`（阶段别名 FROM 除外），digest 在 apply 时由 `docker buildx imagetools inspect` 取多架构 index 摘要写入，共 4 个唯一上游引用（`node:22-bookworm-slim`、`node:22-slim`、`debian:bookworm-slim`、`nginxinc/nginx-unprivileged:stable-alpine`）。
  - A4：`buildx-push.sh` 增加脏工作区守卫：`git status --porcelain` 非空默认拒绝并提示，显式 `--allow-dirty` 逃生；参数解析支持 `--push` 与 `--allow-dirty` 任意位置；tag 规则不变。
- **B. k8s 韧性基线（capability `k8s-deployment` delta）**
  - B1：为 seat-router、assistant-adapter、web-console 三个双副本工作负载在各自清单追加 `policy/v1` PodDisruptionBudget，统一 `minAvailable: 1`；单副本且 Recreate 跑迁移的 seat-ledger 不套阻断式 PDB，取舍与维护窗口写入 `deploy/k8s/README.md`。
  - B2：seat-ledger 增加 startupProbe（`/health/live`，`periodSeconds: 10`、`failureThreshold: 30`，覆盖 300 秒迁移窗口），成功前 liveness 不并发计数，成功后既有探针接管。
- **C. 工程卫生（新 capability `engineering-baseline`）**
  - C1：根 README 目录结构改写为当前真实顶层布局与一句话职责，验证命令与 `scripts/verify-all.sh` 对齐。
  - C2：8 个跟踪文件的他人机器绝对路径中性化：历史计划文档做机械前缀替换（`<仓库根>` 占位）或加失效注记，不改写技术决策；现行 README 命令改仓库相对写法；证据 txt 保留脱敏语义但去掉真实用户名字面量。
  - C3：引入 lint 基线。裁决推荐 Biome 单二进制 + 根 `biome.json` + 根 `npm run lint`，推荐规则集，存量问题以入库基线快照与「只减不增」包装脚本豁免为非阻断项，分期修复；不做大规模风格重写；CI 增加 lint job 列为可选任务。
  - C4：卸载 seat-router 未使用直接依赖 `ipaddr.js` 并更新其 package-lock（`shared/admission` 自身仍使用 ipaddr.js，不受影响）。
  - C5：seat-router 补 characterization/边界单测，覆盖 `dispatch-service.ts`、`identity-service.ts`、`capacity-routes.ts` 未覆盖分支；本项排在 add-seat-dispatch 与 complete-capacity-runtime 合并并 rebase 之后实施，避免与在途改动冲突。

## Non-goals

- 不做网络出口策略与 SSH 隧道（归 harden-egress-network）。
- 不做监控栈、告警规则与 `/metrics` 新增（归 add-observability-stack、harden-agy-runtime）。
- 不做控制台前端卫生（CSP、transport 超时、时区，归 complete-console-operations）。
- 不做 seat-agent init 进程治理与 agy-shell 运行时改造（归 harden-agy-runtime）。
- 本提案阶段不实际构建/推送镜像、不操作集群、不 apply 清单；所有真机命令（imagetools、docker build、`kubectl apply --dry-run=server`）都是 apply 期待用户批准后的任务。
- 不重写历史计划文档的技术内容，不借 lint 做全仓格式化，不升级任何运行时大版本。

## Capabilities

### New Capabilities

- `engineering-baseline`: 仓库工程交付基线的可观察契约——直接依赖与锁文件一致、统一静态检查入口与存量基线、README/入库文档与真实结构和路径约定一致、镜像构建可复现且运行层最小、发布脚本脏树设防。

### Modified Capabilities

- `k8s-deployment`: 以 ADDED delta 增补三条要求——多副本工作负载的 PodDisruptionBudget、seat-ledger 慢启动 startupProbe、全部基础镜像摘要固定与来源可追溯。

## Impact

- 预计 apply 期触碰（批准后）：`services/agy-shell/Dockerfile`、`services/seat-router/Dockerfile`（及可能的 `Dockerfile.dockerignore`）、其余四个 Dockerfile、`deploy/scripts/buildx-push.sh`、`deploy/k8s/{seat-router,assistant-adapter,web-console,seat-ledger}.yaml`、`deploy/k8s/README.md`、根 `README.md`、`docs/superpowers/plans/` 六篇、`pocs/03-agy-shell/evidence/test-output.txt`、`services/seat-router/README.md`、根 `package.json`/`package-lock.json`（Biome）、新增 `biome.json` 与 lint 基线文件/包装脚本、`services/seat-router/package.json`/`package-lock.json`、seat-router 测试文件；可选 `.github/workflows/ci.yml`。
- 合并顺序：C5 与 add-seat-dispatch、complete-capacity-runtime 的代码改动串行，必须在两者合入 master 后 rebase 实施；Docker/k8s 改动与 harden-agy-runtime 对 seat-agent Dockerfile 的潜在修改错开，apply 前 rebase 最新 master 并复核 FROM 行。
- 无数据库迁移、无运行时配置新增、无新服务。
- 闸门：本目录四工件均为草案，用户明确批准前不得进入 apply。
