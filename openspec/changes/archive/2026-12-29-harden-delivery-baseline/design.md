# Design

## Context

本 change 是 2026-12-25 全仓评审 P1-D 组（#35-36）与 P3 工程卫生/部署项的立项工件。所有锚点于 2026-12-28 在 master（HEAD `2aaf52a`）用 Read/Grep 复核；行号会漂移，实施以符号与文件现状为准。

已核实的关键现状：

- 镜像：仓库根有六个 Dockerfile——`services/{agy-shell,seat-router,seat-agent,seat-ledger,assistant-adapter}/Dockerfile` 与 `deploy/docker/web-console.Dockerfile`，合计 25 个 `FROM` 指令，其中 24 个引用上游镜像（另 1 个是 web-console 的 `FROM deps AS build` 阶段内引用），引用 4 个唯一上游 tag：`node:22-bookworm-slim`、`node:22-slim`、`debian:bookworm-slim`、`nginxinc/nginx-unprivileged:stable-alpine`，上游引用全部无 digest。
- 锁文件布局（与任务书「根 lock 唯一」的前提不同，已纠正）：根 `package.json` 的 workspaces 只有 `shared/*` 与 `web/*`，根 `package-lock.json`（lockfileVersion 3）锁定 `shared/admission`、`shared/contracts`、`shared/ledger-client`、`web/console`；五个 service 各自有 `package-lock.json`；`shared/ledger-client` 另有独立锁；`shared/contracts` 与 `shared/admission` 无独立锁。`scripts/verify-all.sh` 头注释明确：shared/web 走根 `npm ci`，services 逐目录 `npm ci`，在 shared 目录内裸跑 `npm ci` 会报错。
- seat-router Dockerfile：服务层安装已是 `npm ci`（28、39 行）；裸 `npm install` 只出现在 shared 两包的构建层（23-24 行，无锁）；运行层 53-54 行从 `build` 阶段整树 `COPY --from=build /build/shared/contracts` 与 `.../admission`，该树含构建层 `npm install` 装入的 devDependencies（contracts 有 typescript/vitest/ajv/tsx 等，admission 有 typescript/vitest）与 src。
- 已验证的对齐样板：`services/assistant-adapter/Dockerfile`（与 seat-router 同构：contracts + admission 两个 file: 依赖）用独立 `runtime-deps` 阶段（71-81 行）从 build 阶段整树拷入 shared 包后在各包目录 `npm install --omit=dev` 剪枝，再 `npm ci --omit=dev` 装服务依赖；运行层（89-90 行）只从 `runtime-deps` 拷剪枝后的 shared 树。seat-ledger Dockerfile 是同构另一样板。两者均已真机构建推送（见 master 近期提交）。
- agy-shell fixtures：`services/agy-shell/Dockerfile` 57-58 行 COPY `fixtures/`，57 行注释自述「生产镜像可删除本行」；Dockerfile 内唯一 `RUN` 冒烟（64 行）只 import 依赖，不碰 fixtures。五个宿主机单测（`test/unit/{ledger,metrics,usage,poc-offline,rounds}.test.ts`）以 `path.join(HERE, '..', '..', 'fixtures', 'fake-agy.mjs')` 从源码树解析夹具并赋给 `AGY_BIN`，不依赖镜像内路径。集群侧 `deploy/k8s/seat-agent.yaml` 的 `AGY_AGENT_AGY_BIN` 指向 `/opt/agy/antigravity`（真实 agy），initContainer 虽 `cp -a /srv/services/agy-shell/. /seed/`，但删除 fixtures 只是少拷一个测试目录，无运行时消费者。
- 构建脚本：`deploy/scripts/buildx-push.sh` 现仅解析 `$1=SERVICE`、`$2=--push`（38-44 行），缺省从环境变量取 registry/project，`GIT_SHA="$(git rev-parse --short HEAD)"`（61 行），以仓库根为上下文 `docker buildx build ... .`（70-75 行）；无工作区干净度检查。
- k8s：`deploy/k8s/` 九个清单。replicas 实测：seat-router 2（`seat-router.yaml:65`）、assistant-adapter 2（`assistant-adapter.yaml:83`）、web-console 2（`web-console.yaml:74`）、seat-ledger 1（`seat-ledger.yaml:52`，`strategy.type: Recreate` 54-55 行）、seat-agent 1、in-cluster PG/Redis 各 1。全目录 grep 无 PodDisruptionBudget。三双副本工作负载的选择器均为 `app.kubernetes.io/name: <svc>` 标签。
- seat-ledger 启动顺序：`src/server.ts` 的 `startLedgerServer` 第 38 行 `await runMigrations(config.databaseUrl)`，第 68 行才 `app.listen`；迁移期间端口未监听，HTTP 探针必然连接失败。`deploy/k8s/seat-ledger.yaml` 现有 liveness（123-129 行：`/health/live`、initialDelay 10、period 10、failureThreshold 用默认 3）与 readiness（130-136 行：`/health/ready`、initialDelay 10、period 10、failureThreshold 3）。健康路由 `src/routes/health.ts`：`/health/live` 恒 200 不触库；`/health/ready` 经 `checkReady` 做 SELECT 1 与迁移 pending 判定，失败 503。
- 文档：根 README 20-35 行目录树仍写 `shared/ # 暂空`，顶层实际已有 `services/`（五服务）、`web/console`、`deploy/{k8s,scripts,docker}`、`openspec/`、`scripts/verify-all.sh`、`docs/superpowers/`。根 README 51 行自称「仓库内任何文件不出现本机用户目录」，现状不满足。
- 机器路径清单（`git grep -l` 实测 8 个跟踪文件，共 9 处）：`docs/superpowers/plans/2026-12-22-add-agy-runtime.md`、`2026-12-22-add-assistant-adapter-phase1.md`、`2026-12-22-add-platform-foundation.md`、`2026-12-22-add-seat-ledger.md`、`2026-12-23-add-assistant-adapter-phase2.md`、`2026-12-23-add-seat-pool-scheduling-group1.md`（2 处）、`services/seat-router/README.md:323`（现行构建说明里的 `cd`）、`pocs/03-agy-shell/evidence/test-output.txt:4`（脱敏说明行本身含用户名字面量）。任务书称「8 个全部在 plans」与实测不符：plans 内为 6 个，另有 1 个现行 README 与 1 个证据文本。
- lint 现状：全仓无 biome/eslint/oxlint 配置，无根 `lint` 脚本，`web/console/package.json` 也无 lint；TS/TSX 文件约 419 个（不含 node_modules/.worktrees），其中 seat-router 62、web/console 77。
- 依赖：`services/seat-router/package.json:22` 声明 `"ipaddr.js": "^2.5.0"`，本服务 package-lock 有该直接条目；`src/` 全量 grep 无 `from 'ipaddr'`，`test/` 仅 `test/unit/source-ip.test.ts:37` 一条注释提到名字，无 import；`shared/admission/package.json:29` 自身直接依赖 ipaddr.js（其源码真实使用），故该包不会从仓库消失。
- 测试布局：`src/scheduling/dispatch-service.ts` 导出 `DispatchService`（182 行），现有覆盖主要在 `test/unit/chat-dispatch.test.ts` 与 `test/integration/scheduling-dispatch-service.test.ts`；`src/scheduling/identity-service.ts` 无同名单测（校验逻辑散见 caller-* 等）；`src/capacity/capacity-routes.ts` 仅由 `test/integration/capacity-admin-api.test.ts`（真机 PG）覆盖，缺纯注入式分支测试。add-seat-dispatch（active，tasks 9/18）与 complete-capacity-runtime（今日新脚手架，将改 capacity-routes）都在演这些文件。

## Goals / Non-Goals

Goals：

- 消除已确认的镜像内容泄漏与不可复现安装点，建立 digest 与脏树两类来源可追溯机制。
- 给双副本工作负载最小中断保护，给 seat-ledger 迁移期正确探针语义。
- 让文档与仓库现状一致、清除他人机器路径、建立不阻断存量开发的 lint 基线、清除僵尸直接依赖、补关键纯单测。
- 全部验收可由命令输出或 `openspec validate --strict` 复核；真机项显式标注 DEFERRED。

Non-Goals：见 proposal「Non-goals」。本 design 不展开网络策略、监控、控制台前端卫生、agy-runtime 治理。

## Decisions

### D1 锁文件事实纠正与 seat-router Dockerfile 统一方案

任务书假设「根 package-lock 是唯一锁文件、seat-router 构建层要把普通 npm install 换 npm ci」。核实后修正为两层事实：

1. 服务层（seat-router 28、39 行）已经是 `npm ci` + 本服务锁，无需再改。
2. 裸 `npm install` 只用于无锁的 `shared/contracts`、`shared/admission`；它们是根 workspaces，锁来源是根 `package-lock.json`。

统一运行层方案选 assistant-adapter 模式（最近同构且已真机构建），不发明第三套布局：

- seat-router Dockerfile 新增/改造 `prod-deps`（或更名 `runtime-deps` 以对齐命名）阶段：从 `build` 阶段拷入含 dist 的 shared 两包整树，在两包目录执行生产依赖安装/剪枝（`npm install --omit=dev` 仅作为 D1.2 根锁改造完成前的过渡形态），服务目录保持 `npm ci --omit=dev`。
- 运行层 53-54 行的 `COPY --from=build` 改为 `COPY --from=prod-deps`，与 assistant-adapter 89-90 行逐字同构；运行层只保留 package.json + dist + migrations + 生产 node_modules + 剪枝后的 shared 包根。
- 验收：镜像内 `find /app/shared -name typescript -o -name vitest` 无输出；`node --input-type=module -e "await import('@jupiter/contracts'); await import('@jupiter/admission'); console.log('seat-router runtime deps OK')"` 成功（可加到 Dockerfile `RUN` 冒烟，对齐其余四镜像）。

D1.2 可复现安装的目标形态（本 change 内完成，逐镜像构建门禁）：

- 对 shared/contracts、shared/admission 的依赖安装统一改为根锁驱动：在 Dockerfile 构建阶段 `COPY package.json package-lock.json ./` 与两包 manifest/src，然后 `npm ci --no-audit --no-fund --workspace @jupiter/contracts --workspace @jupiter/admission`，再 `npm run build --workspace ...`（web-console.Dockerfile 28-43 行已验证同一机制）。
- 同步放宽对应 `Dockerfile.dockerignore`：白名单增加 `!package.json`、`!package-lock.json`（现状 seat-router.dockerignore 首行 `*` 后只放行 shared/services，根清单被排除）。
- 运行层依赖解析有两种已识别落法，apply 时以真实 `docker build` 冒烟二选一：其一，runtime-deps 阶段用 `npm ci --omit=dev --workspace ...` 后把提升到根 `node_modules` 的生产依赖随 shared 包一起按 Node 解析路径拷贝；其二，保留 assistant-adapter 现行的「shared 包目录内 `npm install --omit=dev`」剪枝（其注释明确这是已实测形态）。若根锁形态在 arm64 机构建 amd64 镜像时无法通过运行层 import 冒烟，允许回退其二，但必须在 tasks 勾选注记与本 design 记录失败现象，不得把未过冒烟的 Dockerfile 当作完成。
- 其余四个服务 Dockerfile 在 A3 digest 同次修改中套用同一根锁改造；web-console 已符合，仅复核。这样「构建层无裸 npm install」成为全仓终态；过渡形态不得跨 change 遗留。

### D2 agy-shell fixtures 剔除边界

删除 `services/agy-shell/Dockerfile` 57-58 行（含上一行可删注释或改写为「fixtures 仅宿主机测试使用，不进镜像」）。不删除仓库内 `fixtures/` 目录，不改 dockerignore 白名单中 `!services/agy-shell/fixtures/**`（保留白名单无害；若希望上下文最小可一并删除该行，但非必须，倾向保留以减少改动面）。验收靠：宿主机 `cd services/agy-shell && npx vitest run` 全绿（证明源码树夹具可用）；apply 期经用户批准后 `docker build` 并 `docker run --rm <img> find /srv/services/agy-shell -maxdepth 2 -name fixtures` 无输出，且 Dockerfile 现有依赖冒烟 `RUN` 通过。不新增镜像内 fixture 冒烟。

### D3 基础镜像 digest 钉版与维护策略

- 钉版对象是引用上游镜像的 24 个 FROM 行；`FROM deps AS build` 这类引用本 Dockerfile 内已定义阶段别名的指令保持原样，不能也不需要拼 digest。
- 钉的是多架构 manifest index 摘要（manifest list digest），不是单 amd64 manifest 摘要：构建机 arm64 与目标 linux/amd64 都要能解析同一 `name:tag@sha256:<index>`。取值命令（apply 时执行，需网络与用户批准）：
  - `docker buildx imagetools inspect node:22-bookworm-slim`
  - `docker buildx imagetools inspect node:22-slim`
  - `docker buildx imagetools inspect debian:bookworm-slim`
  - `docker buildx imagetools inspect nginxinc/nginx-unprivileged:stable-alpine`
- 预期：输出顶部含 `Name: docker.io/library/...` 与 `Digest: sha256:` 加 64 位十六进制；取该顶层 Digest（非 `Manifests:` 表格内各平台子 digest）。同一 tag 在多个 FROM 行（含多阶段）重复使用同一 digest。写法：`FROM node:22-slim@sha256:<digest> AS build`。
- 来源可追溯：tasks 要求把四个 digest、取值日期、上游 tag 记录在 tasks 勾选注记或 apply 期验证报告；Dockerfile 头注释可加一行「digest 取值日 2026-12-xx，更新见 deploy/k8s/README 或本 tasks」。不引入 renovate/dependabot 等新依赖与机器人（GitHub Actions 依赖更新机器人属未来 change）；更新方式为人工定期或安全公告驱动重跑同一命令并提普通改动。风险与对策见 Risks。

### D4 脏工作区守卫与参数解析

- 守卫位置：参数与环境变量校验之后、`docker buildx build` 之前；检查目录固定为仓库根（脚本本就要求在仓库根执行且上下文为 `.`），用 `git status --porcelain`（含未跟踪文件，未跟踪文件同样可能被 `COPY` 进构建上下文）。输出非空即列出前若干行并退出非零，提示：`工作区不干净；镜像 tag 仅为 HEAD 短 sha，不能唯一对应内容。确认要继续请加 --allow-dirty（产物将带 -dirty 警告语义但 tag 不变），或先提交/清理。`
- 逃生口：显式 `--allow-dirty` 长参数；不提供环境变量（任务只要求显式参数，避免 CI 悄悄放行）。放行时打印 `WARN: 脏树构建，tag=<sha> 不唯一对应内容`，脚本末尾 `OK` 行保持不变。
- 参数解析重写为 while/case 循环，支持 `buildx-push.sh <service> [--push] [--allow-dirty]`，两 flag 任意顺序；未知参数打印 usage 并 `exit 2`。`SERVICE` 仍为第一个非 flag 位置参数。
- 不把脏标记编进 tag：任务明确 tag 仍取 HEAD 短 sha；守卫理由正是脏树时 tag 不唯一，故不发明 `-dirty` 后缀（后缀会破坏部署清单 `<GIT_SHA>` 替换约定与回滚对齐）。
- 可测性：守卫在调用 docker 之前，单测用临时 git 仓库 + PATH 假 `docker`（记录参数到文件）跑脚本：干净树调用假 docker 成功；脏树无 flag 非零且假 docker 未被调用；脏树加 `--allow-dirty` 假 docker 收到 build 参数。不依赖真实构建。

### D5 PDB 阈值：三双副本统一 minAvailable: 1

- 选型：`minAvailable: 1` 而非 `maxUnavailable: 1`。当前两副本下两者都只允许一次驱逐，但 `minAvailable` 表达「任何自愿中断后至少剩一个就绪副本」的容量下限，且未来 HPA/手动扩到 3 副本时语义仍是保 1（保守），不会因副本数变化自动放大可同时失踪的数量；`maxUnavailable` 的绝对值/百分比随副本数变化，需要二次裁决。
- 资源形态：`policy/v1`、`kind: PodDisruptionBudget`，`metadata.name` 与 Deployment 同名（如 `seat-router`），`namespace: <NAMESPACE>`，`spec.selector.matchLabels` 复用 Deployment 的 `app.kubernetes.io/name` 标签，`minAvailable: 1`。PDB 追加在各组件现有 yaml 末尾（与 ConfigMap/Secret/Deployment/Service 同文件，减少文件数与 README 清单改动）。
- 已知限制（不在本 change 扩大）：现状无 pod 反亲和/拓扑分布约束，两副本可能调度到同一节点；此时 drain 该节点，PDB 会阻止第二个副本驱逐直到第一个在他节点重建完成，drain 变慢但安全。反亲和策略属调度韧性议题，超出 #35-36 范围，只在 README 遗留项登记。
- seat-ledger 单副本不套 PDB：`minAvailable: 1` 会让任何 eviction 永远被拒，节点 drain 卡死；`maxUnavailable: 0` 等价阻断。它是 Recreate + 启动迁移的有状态迁移角色，本 change 不给虚假的「零中断」保证。替代是在 `deploy/k8s/README.md` 增「维护窗口与中断取舍」小节：drain 前预期 ledger 单副本随驱逐中断、Recreate 后重跑迁移（迁移幂等），维护窗口内先确认无在途台账写入；多副本前置条件仍是 Dockerfile/yaml 既有注释中的迁移并发验证。seat-agent 与 in-cluster PG/Redis 同为单副本，同理不套 PDB（PG/Redis 已标注仅试点）。

### D6 seat-ledger startupProbe 参数

- 探针：`httpGet: path: /health/live, port: http`（恒 200、不触库，避免迁移期 DB 状态影响探针）；`periodSeconds: 10`、`timeoutSeconds: 3`、`failureThreshold: 30`，即容器启动后给 300 秒启动预算；`successThreshold: 1`。
- 语义：startupProbe 成功前，kubelet 暂停 liveness/readiness 探针（官方探针语义），迁移慢不再被 liveness 杀；startupProbe 成功后 liveness（现有 `/health/live`）与 readiness（`/health/ready`）接管。若 300 秒仍未监听，startupProbe 失败，kubelet 按重启策略重启（此时判定为真卡死/迁移失败，重启合理）。
- 不把阈值调得更大：迁移是幂等 SQL，现场常规窗口远小于 300 秒；300 秒是兜底而非目标。参数在 README 注明可按现场迁移时长调整。
- 不新增专门启动端点：`/health/live` 已存在且语义合适；新增 `/health/startup` 会扩大服务改动面并要求改 TS，无收益。

### D7 lint 选型：Biome 单二进制 + 基线快照「只减不增」

比较两案：

| 维度 | Biome（推荐） | ESLint flat config |
|---|---|---|
| 依赖面 | 根 devDependency 一个 `@biomejs/biome`（含 lint/format），无插件生态安装 | eslint + typescript-eslint + react/hooks 等多包，根锁改动大；services 非 workspaces 也要能被根配置覆盖 |
| TS/TSX | 原生解析，零 parser 配置即可 lint `.ts/.tsx` | 需配置 parser、project/service 或关闭类型感知；React 规则靠插件 |
| 改动面 | 一个根 `biome.json` + 一个 npm script；不启用 format 写回 | 一个或多个 `eslint.config.mjs`，可能要按包 overrides |
| 规则深度 | 推荐基线覆盖常见错误/异味，无类型感知规则 | 规则更深、可类型感知，但存量报错量大，分期成本高 |
| CI 成本 | 单二进制，冷启动快 | npm 依赖树大，缓存与审计面更大 |

裁决：采用 Biome。目标是「有统一静态检查地板」，不是风格统一；不运行 `biome format --write`，不做全仓格式化。若未来 React Hooks 规则或类型感知规则成为硬需求，再以独立 change 评估 ESLint 迁移（Biome 配置可作为迁移基线）。

基线机制（防止「推荐规则一开、几千报错、要么大规模重写要么关掉」）：

- 根 `biome.json`：`vcs.enabled=true` 走 gitignore；`files.includes` 限定 `services/**/*.ts`、`shared/**/*.ts`、`web/console/src/**/*.{ts,tsx}`、根 `scripts/**/*.mjs`（如适用），排除 `**/dist/**`、`**/node_modules/**`、`pocs/**`、`docs/**`、`openspec/**`、`.worktrees/**`；`linter.rules.recommended=true`；formatter 仅配置不执行写回。
- 新增零依赖包装脚本 `scripts/lint-baseline.mjs`（node 内置模块）：执行 `npx biome lint --reporter=json`（或 `biome check --lint-only` 的 JSON 输出，apply 时按实际 CLI 版本 1.x 参数校准），把当前诊断按 `(file, rule)` 聚合计数，与入库基线 `lint/baseline.json` 比较：基线内条目降级为「已豁免」打印；任何基线外的 error 级诊断或同 `(file, rule)` 计数超过基线即退出 1；计数下降时提示可更新基线（`--update` 重写快照，快照更新必须随附分期修复说明）。
- 初始基线在 apply 第一步生成并入库，`npm run lint` = `node scripts/lint-baseline.mjs`，在主检出必须退出码 0；同时保留 `npm run lint:raw` 直接输出 Biome 全文供修复。
- 分期：tasks 3.3 要求把基线中计数最高的前三类规则登记为后续修复项（可写入 `lint/README.md` 或基线文件 `meta.burndown`），每修复一批用 `--update` 收紧基线；本 change 不承诺清零。
- CI：`.github/workflows/ci.yml` 增加独立 `lint` job（ubuntu、Node 22、`npm ci` 根依赖后 `npm run lint`），列为 tasks 3.4；若 apply 时发现根 `npm ci` 与现有缓存策略冲突，可先以 `continue-on-error` 或仅在 PR 触发落地，但 spec 要求最终 `npm run lint` 本地退出码 0，CI job 为 SHOULD 级增量。

### D8 文档机器路径中性化原则

- 统一前缀替换：把历史文档中匹配正则 `/Users/ka[x]in/00[.]github-private/Jupiter` 的机器前缀（他人机器上的仓库绝对路径）机械替换为 `<仓库根>`（保留其后的 `.worktrees/<task>` 等相对后缀与命令结构）；独立成行的 `cd <机器前缀>/.worktrees/x` 变为 `cd <仓库根>/.worktrees/x`。这是占位符替换，不改动任何技术决策、命令参数、验收标准或历史叙述。
- 不逐篇加失效注记（避免 6 篇重复噪声）；在 `docs/superpowers/plans/` 目录若已有 README/index 则加一句「2026-12-28 起历史计划中的 `<仓库根>` 为占位符，原始绝对路径属于他人机器，已中性化」；无 index 时不新建文件，改在 tasks 勾选注记与本 design 记录。
- 现行文档区别对待：`services/seat-router/README.md:323` 是面向当前使用者的构建说明，改为可移植写法 `cd "$(git rev-parse --show-toplevel)"` 或文字「在仓库根执行」。
- 证据文本：`pocs/03-agy-shell/evidence/test-output.txt:4` 的脱敏说明行（含原机器用户名字面量）改为「路径脱敏：原机器用户主目录 → ~」，保留脱敏说明的证据语义，不改动证据数据行。
- 本 change 自身工件的卫生：proposal/design/tasks/spec 不写入完整泄露字面量；复查命令一律用正则字符类断开形式 `git grep -nE '/Users/ka[x]in/00[.]github-private'`（该正则能匹配待清理原串，而工件文本本身不含连续的完整泄露路径）。验收以该命令清理后无输出、且通用模式 `git grep -nE '/Users/[A-Za-z0-9._-]+/00[.]github-private'` 无输出为准。

### D9 README 改写口径

根 README 保留 POC 历史与知识库分工章节，只重写「目录结构」一节为当前布局：`pocs/`（POC 证据）、`services/`（五个可部署服务，逐个一句话职责）、`shared/`（三个共享包：contracts 契约、admission 准入、ledger-client 台账客户端）、`web/console`（管理控制台）、`deploy/k8s`（九江清单）与 `deploy/scripts`（buildx 发布）、`openspec/`（规格驱动变更与主 spec）、`scripts/verify-all.sh`（全仓验证唯一入口）、`docs/`（公共口径与 superpowers 历史计划）。命令段与 verify-all 对齐：仓库根 `npm ci`、`bash scripts/verify-all.sh`、`npx openspec validate <change> --strict`；不臆造脚本（当前 `scripts/` 只有 verify-all.sh）。

### D10 依赖卸载与补测排序

- `ipaddr.js`：在 `services/seat-router` 执行 `npm uninstall ipaddr.js`（自动改 package.json 与 package-lock.json），不手改 lock；卸载后 `npm ci`、`npx vitest run`、`node_modules/.bin/tsc --noEmit` 全绿；再 `grep -R "ipaddr" src test` 仅剩（或删除）source-ip.test.ts 第 37 行注释中的名字——倾向把该注释改写为不依赖包名的表述（如「归一化为标准 IPv6 字符串」），使 grep 归零。shared/admission 的同名依赖不动。
- 补测排序：C5 必须在 add-seat-dispatch 与 complete-capacity-runtime 合入 master 后 rebase 实施。只加 characterization 与边界测试：用 fake pg/fetch/注入式 deps 覆盖 `DispatchService` 的取消/超时/上游错误/不可用分支、`IdentityService`（identity-service.ts 内校验/映射函数）的非法参数、重复 id、渠道枚举、快照空值分支，以及 `registerCapacityAdminRoutes` 的鉴权、参数校验、404/409 映射（不依赖真 PG 的 fastify inject）。不断言在途 change 正在修改的内部实现细节（如行锁 SQL 文本），避免冲突；冲突时以在途 change 为准并丢弃重复用例。

## Risks / Trade-offs

1. digest 钉版后安全更新滞后：钉 digest 牺牲了浮动 tag 自动拿补丁的便利。对策：tasks 固化四条 imagetools 取值命令与日期记录；安全公告（Node/Debian/nginx）驱动人工更新；未来 robot/renovate 另立 change。镜像构建本就是发布前显式动作，digest 让「构建时用了什么」可追溯，回滚与漏洞定位更快，收益大于滞后成本。
2. lint 基线掩盖存量问题：基线快照可能被当成永久豁免。对策：基线文件入库且 `(file,rule)` 计数只减不增，包装脚本对超基线新问题失败；`lint/README.md` 或 `meta.burndown` 登记前三类规则与分期任务；每批修复用 `--update` 留 diff 供评审。
3. 根锁 workspace 安装改造运行层布局：file: 相对 symlink + npm workspaces 提升（hoist）可能让 shared 包生产依赖解析位置与现状不同。对策：D1.2 明确以镜像内 import 冒烟为硬门禁，失败回退 assistant-adapter 已验证的包目录 `npm install --omit=dev` 形态，并在 tasks 记录；不实际推送未过冒烟镜像。真机 amd64 构建慢，安排在用户批准后的 apply 阶段。
4. PDB 与单节点调度：minAvailable:1 在两副本同节点时会让 drain 变慢而非失败；这是安全方向的失败（阻止驱逐），可接受；反亲和不在本 change。
5. startupProbe 300 秒掩盖迁移真卡死：探针只在启动期生效，且 300 秒后重启；迁移日志与 k8s 事件仍可观测。阈值在 README 标注可调。
6. 文档中性化的历史保真：机械前缀替换可能让历史命令看起来路径不真实。对策：统一 `<仓库根>` 占位本身即表达「原路径已中性化」，且在 D8 记录原则；不改命令其余部分，历史决策零改写。
7. 与在途 change 冲突：seat-router Dockerfile 可能被 harden-agy-runtime 触碰（seat-agent），capacity-routes/dispatch-service 被在途特性修改。对策：apply 前 rebase 最新 master，C5 明确后置；Dockerfile digest 编辑与在途改动在同一行时以 rebase 冲突解决为准并重新跑构建冒烟。

## Migration Plan

无数据迁移、无新环境变量、无新端口。Apply 推荐顺序（每步独立可验证、可回滚）：

1. 文档与卫生低风险组：README 目录树、8 文件路径中性化、ipaddr 卸载。回滚 = `git checkout -- <files>`（apply 分支未合并前）。
2. lint 基线：加 Biome 配置、基线与包装脚本、根 script；基线快照为首轮现状，不阻断。
3. k8s 模板：三个 PDB + seat-ledger startupProbe + README 维护窗口；先 `kubectl apply --dry-run=client`（本地），server dry-run 与实际 apply 属真机项，需用户批准与可达集群。
4. 镜像与脚本：fixtures 删除、seat-router 运行层对齐、根锁改造、digest 钉版、脏树守卫；逐镜像 `docker build` 冒烟（需批准），不推送。
5. 补测：在途 change 合并后 rebase，补 characterization 单测。
6. 全量验证：`bash scripts/verify-all.sh`、`npm run lint`、`openspec validate harden-delivery-baseline --strict`；真机项在验证报告如实标注 DEFERRED/已执行。

合并与 worktree 收尾遵循全局 AGENTS.md：批准后建 `.worktrees/harden-delivery-baseline` 与同名分支，小步提交；收尾先 rebase master、合并推送，再回主检出 `pwd` 确认，最后删 worktree 与分支。

## Verification Plan

- `npx openspec validate harden-delivery-baseline --strict` 退出码 0 且输出 valid（不用 `--all`）；每个 Requirement 正文 ≤500 字符、至少一个恰好四级标题的 `#### Scenario:`（WHEN/THEN）。
- `npm run lint` 退出码 0；故意新增一条超基线诊断时包装脚本退出 1（自验后还原）。
- `bash scripts/verify-all.sh` 全绿（含 ipaddr 卸载后的 seat-router）；`npm ci` 对各锁文件无漂移报错。
- `bash -n deploy/scripts/buildx-push.sh` 语法通过；临时 git 仓库 + 假 docker 验证守卫三场景（干净/脏拒绝/脏+flag 放行）。
- Docker：四个 imagetools 命令输出 digest 并回填；`grep -hE '^FROM (node:|debian:|nginxinc/)' services/*/Dockerfile deploy/docker/*.Dockerfile | grep -v '@sha256:'` 无输出（24 个上游引用全部钉版，阶段别名 FROM 不在此模式内）；agy-shell 与 seat-router 本地/交叉构建（批准后）及容器内冒烟通过；`git status --porcelain` 驱动的守卫手工抽验。
- k8s：`kubectl apply --dry-run=client -f deploy/k8s/...` 通过；`--dry-run=server` 与 PDB 实际接受、startupProbe 生效属九江真机项，未执行不得勾选为已验证。
- 路径：实施者本地运行 `git grep -nE '/Users/ka[x]in/00[.]github-private'` 与通用模式 `git grep -nE '/Users/[A-Za-z0-9._-]+/00[.]github-private'`，清理后两者均无输出（本 change 归档工件自身也不引入完整字面量）。

## Open Questions

- CI lint job 是本 change 必做还是首个 follow-up：tasks 默认提供任务，apply 时按 CI 分钟数与网络情况由用户确认是否同批启用。
- digest 定期更新机器人（Renovate/Dependabot 或自研 workflow）的归属 change：建议未来立 `harden-image-digest-refresh`，本 change 只留人工命令与记录格式。
- PDB 是否配合 pod 反亲和/拓扑分布约束：建议随九江真机调度观察后在部署韧性后续 change 决定，本 change 只登记。
