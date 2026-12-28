# Tasks

> ✅ **立项评审通过（2026-12-28，受用户委托代评）**：四工件经独立评审并完成 P1 修订（结论见本目录 review-notes.md）。实施放行：巡检自动化/子代理可创建 worktree 实施本 change，但必须遵守——任务内 BLOCKED-ON-USER/BLOCKED-ON-现场/真机 apply 与用户凭证项仍是硬门不得绕过；真实外部调用一律 mock；同文件串行合并纪律照 proposal 执行；绝不 git push。

> 执行约定（用户批准 apply 后生效）：按全局 worktree 纪律建 `.worktrees/harden-delivery-baseline` 与分支 `harden-delivery-baseline`，全程在 worktree 内小步提交。本地验证：仓库根 `bash scripts/verify-all.sh`、根 `npm run lint`、`npx openspec validate harden-delivery-baseline --strict`（不用 `--all`）；seat-router 目录 `npx vitest run` 与 `node_modules/.bin/tsc --noEmit`。镜像构建/推送、`docker buildx imagetools inspect` 联网取 digest、`kubectl apply --dry-run=server` 与集群 apply 均为批准后的实施/真机项，未执行不得勾选或标注为已验证。C5 补测必须在 add-seat-dispatch 与 complete-capacity-runtime 合入 master 后 rebase 再做。

## 1. 镜像与构建

- [x] 1.1 移除 agy-shell 生产镜像 fixtures：删除 `services/agy-shell/Dockerfile` 约 57-58 行的 `COPY services/agy-shell/fixtures ./fixtures`，把 57 行注释改写为「fixtures 仅宿主机测试经源码相对路径使用，不进生产镜像」；不删仓库内 `services/agy-shell/fixtures/` 目录，不改测试。
  - ✅ 2026-12-28 完成（提交 f040c3e）。grep fixtures 只剩说明性注释无 COPY；agy-shell vitest 经 verify-all 全绿（夹具仍从源码树解析）；镜像内实测 `docker run --rm <img> find /srv -maxdepth 4 -name fixtures` 无输出。
  - 预期：Dockerfile 运行层不再出现 fixtures COPY；`services/agy-shell/test/unit/{ledger,metrics,usage,poc-offline,rounds}.test.ts` 仍以 `path.join(HERE,'..','..','fixtures','fake-agy.mjs')` 解析夹具。
  - 验证：`cd services/agy-shell && npx vitest run` 全绿（退出码 0）；`grep -n "fixtures" services/agy-shell/Dockerfile` 只剩说明性注释、无 COPY 指令。
- [x] 1.2 seat-router 运行层拷贝卫生对齐 assistant-adapter 模式：把 `services/seat-router/Dockerfile` 的 `prod-deps` 阶段改造为 `runtime-deps` 同构阶段——从 build 阶段拷入含 dist 的 `shared/contracts`、`shared/admission` 整树，在两个 shared 包目录做生产依赖安装/剪枝，服务目录保持 `npm ci --omit=dev`；运行层约 53-54 行改为 `COPY --from=prod-deps`（或 `runtime-deps`）的 shared 包根，禁止再 `COPY --from=build` 整树。
  - ✅ 2026-12-28 完成（提交 f040c3e）。最终落法注记：design D1.2 的**目标形态**（runtime-deps 阶段根锁 `npm ci --omit=dev --workspace` 两 workspace + hoist 树随拷）一次构建冒烟即通过，未触发回退到包目录 npm install 剪枝形态。运行层新增 `COPY --from=runtime-deps /build/node_modules /app/node_modules`（@jupiter/* 相对 symlink 与仓库布局同构）并加 import 冒烟；本地 arm64 构建 `docker build` 退出 0，冒烟打印 seat-router runtime deps OK；`docker run --rm <img> find /app/shared -type d -name typescript -o -type d -name vitest` 无输出（shared 树无 src/test/node_modules，devDeps 零残留；contracts 包内 fixtures/data/schemas 等静态资源随树保留，可能被 dist 相对引用，深剪枝超出本项验收）。
  - 预期：运行层 shared 树不含 typescript/vitest/tsx/ajv 等 devDependencies 与构建层 node_modules；布局仍满足 `node_modules/@jupiter/*` 相对 symlink（`../../../../shared/*`）。
  - 验证：Dockerfile 内加或复用运行层冒烟 `RUN node --input-type=module -e "await import('@jupiter/contracts'); await import('@jupiter/admission'); console.log('seat-router runtime deps OK')"`，批准后 `docker build` 成功并打印该 OK；`docker run --rm <img> sh -c "find /app/shared -type d -name typescript -o -type d -name vitest"` 无输出。
- [x] 1.3 seat-router shared 安装改根锁驱动：在 `services/seat-router/Dockerfile` 构建阶段增加 `COPY package.json package-lock.json ./`（保持 WORKDIR 与现有 `/build` 布局一致）与 shared 包 manifest/src，用 `npm ci --no-audit --no-fund --workspace @jupiter/contracts --workspace @jupiter/admission` 替代 23-24 行两个裸 `npm install`，再以 `npm run build --workspace @jupiter/contracts`、`npm run build --workspace @jupiter/admission`（或等价 `npm --workspace ... run build`）产出 dist；同步在 `services/seat-router/Dockerfile.dockerignore` 白名单顶部增加 `!package.json` 与 `!package-lock.json`（保持其余 `*` 排除与 node_modules/dist 排除不变）。
  - ✅ 2026-12-28 完成（提交 f040c3e）。构建日志确认 npm ci 按根 lockfileVersion 3 装两 workspace，无浮动解析；本地 `docker build -f services/seat-router/Dockerfile -t jupiter-smoke:seat-router .` 退出 0 且运行层冒烟 OK，未触发回退条款。
  - 预期：构建日志显示 npm ci 按根 lockfileVersion 3 安装，无 `npm install` 的浮动解析；两 shared 包 dist 生成，服务 `npm ci` 与 `npm run build` 成功。
  - 验证：批准后在仓库根执行 `docker build -f services/seat-router/Dockerfile -t seat-router:baseline .` 退出码 0 且运行层冒烟 OK；若运行层因 hoist 布局找不到 shared 生产依赖，按 design D1.2 回退到包目录 `npm install --omit=dev` 剪枝形态，并在本任务注记失败现象与最终落法，不得带未过冒烟镜像收尾。
- [x] 1.4 其余 Dockerfile 同一根锁统一：对 `services/agy-shell/Dockerfile`、`services/seat-agent/Dockerfile`、`services/seat-ledger/Dockerfile`、`services/assistant-adapter/Dockerfile` 中 shared 包的裸 `npm install`（contracts/admission/ledger-client 构建层与 runtime-deps 层）套用根锁 `npm ci --workspace @jupiter/<pkg>` 方案，逐个更新对应 `Dockerfile.dockerignore` 白名单放行根 `package.json`、`package-lock.json`；`deploy/docker/web-console.Dockerfile` 已是根锁模式，只复核不改。
  - ✅ 2026-12-28 完成（提交 f040c3e + 5eb852e）。范围修正注记：实际为 7 个 Dockerfile（design 锚点漏了 state-sync.Dockerfile，其无 npm 安装仅钉 digest）；ledger-client 有独立 package-lock 保持自有锁 `npm ci`，锁来源可追溯。`grep -n "npm install" services/*/Dockerfile deploy/docker/*.Dockerfile` 仅剩 16 处注释、零可执行指令。逐镜像本地 arm64 `docker build` 全部退出 0 且 runtime deps 冒烟打印 OK。实现偏差一处：assistant-adapter build 阶段需补拷 admission-build 的 hoist node_modules（否则服务 tsc 报 TS2339/TS2741，d.ts 的 fastify/ioredis 类型引用解析不到），已修复并记入 Dockerfile 注释（5eb852e）。
  - 预期：六个 Dockerfile 的依赖安装均可追溯到某个 package-lock（服务锁或根锁），无新增无锁浮动安装；各镜像相对 symlink 布局不变。
  - 验证：`grep -n "npm install" services/*/Dockerfile deploy/docker/*.Dockerfile` 仅允许出现在注释或经 1.3 注记的回退形态；批准后逐镜像 `docker build`（至少 agy-shell、seat-ledger、assistant-adapter、seat-agent）退出码 0 且各自既有 runtime deps 冒烟打印 OK。
- [x] 1.5 上游镜像 FROM 全部钉 digest：批准联网后对 4 个唯一引用执行 `docker buildx imagetools inspect <ref>`——`node:22-bookworm-slim`、`node:22-slim`、`debian:bookworm-slim`、`nginxinc/nginx-unprivileged:stable-alpine`——取每个输出顶部 `Digest: sha256:` 后的 64 位摘要（多架构 index 摘要，非 Manifests 表内子摘要），把六个 Dockerfile 中 24 个引用上游镜像的 FROM 行改写为 `<ref>@sha256:<digest>`（多阶段同一 tag 复用同一 digest）；`deploy/docker/web-console.Dockerfile` 的 `FROM deps AS build` 是阶段别名引用，保持不钉。
  - ✅ 2026-12-28 完成（提交 f040c3e）。范围修正注记：实测 7 个 Dockerfile、25 个上游 FROM、5 个唯一引用（design 写 6/24/4，漏了 state-sync.Dockerfile 的 alpine:3.22，spec「全部上游引用」口径执行）。digest 取值日 2026-12-28（本机 docker 29.10.2 / buildx 0.39.0，`docker buildx imagetools inspect <ref>` 顶层 Digest）：
    - `node:22-bookworm-slim` = `sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e`
    - `node:22-slim` = `sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e`（与 bookworm-slim 当前同 index，属正常）
    - `debian:bookworm-slim` = `sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c`
    - `nginxinc/nginx-unprivileged:stable-alpine` = `sha256:f5116ed4606f3eb015dd4a8e28cb9b351476dc0ad4bc6e9f93b19cec130cdf03`
    - `alpine:3.22` = `sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f`
    反向解析 `imagetools inspect <ref>@sha256:<digest>` 5/5 Name 一致；FROM 缺口 grep（含 alpine 前缀扩展）无输出；`FROM deps AS build` 保持未钉；7/7 镜像钉版后本地构建成功（digest 解析到同一多架构清单）。
  - 预期：每个上游镜像 FROM 都含 `@sha256:[0-9a-f]{64}`；同一上游 tag 的 digest 跨文件一致；阶段别名 FROM 不变；构建仍解析到同一 tag 的多架构清单。
  - 验证：`grep -hE "^FROM (node:|debian:|nginxinc/)" services/*/Dockerfile deploy/docker/*.Dockerfile | grep -v "@sha256:"` 无输出；`grep -n "^FROM deps AS build" deploy/docker/web-console.Dockerfile` 仍命中；把四个 digest、取值日期（2026-12-xx）与命令输出摘要记入本任务勾选注记或 apply 期验证报告；`docker buildx imagetools inspect <ref>@sha256:<digest>` 能解析且 Name 与原 tag 一致。
- [x] 1.6 `deploy/scripts/buildx-push.sh` 增加脏工作区守卫：把 `$2` 单参数判断重写为 while/case 参数解析（支持 `<service>` 位置参数、`--push`、`--allow-dirty`，未知参数 `exit 2` 并打印 usage）；在环境变量校验后、`docker buildx build` 前执行 `git status --porcelain`，非空时打印脏文件数量与前若干条目、提示脏树 tag 不唯一对应内容及 `--allow-dirty` 用法并以非零退出；显式 `--allow-dirty` 时打印 `WARN: 脏树构建，tag=<sha> 不唯一对应内容` 后继续；tag 仍为 `git rev-parse --short HEAD`，不引入 dirty 后缀。
  - ✅ 2026-12-28 完成（worktree 提交 f040c3e）。`bash -n` 退出 0；shellcheck 本机未安装，按任务约定跳过不安装；JUPITER_PUSH=1 环境变量语义保留（与 --push 同给只产生一次 --push）。
  - 预期：脏树无 flag 时脚本在调用 docker 前退出非零；`--allow-dirty` 与 `--push` 任意顺序可解析；干净树行为与现状一致，成功末行仍为 `OK <tag>`。
  - 验证：`bash -n deploy/scripts/buildx-push.sh` 退出码 0；`shellcheck`（若本机已有，不为此安装）无新增告警；1.7 的假 docker 三场景全过。
- [x] 1.7 守卫无依赖测试：在系统临时目录建最小 git 仓库并复制脚本所需目录结构（或用临时 `PATH` 假 `docker` 与真实 Jupiter 仓库的 worktree 临时副本），用记录参数的假 `docker` 验证：干净树执行到假 docker 且退出 0；制造未提交修改后不带 `--allow-dirty` 非零退出且假 docker 未被调用；带 `--allow-dirty` 时假 docker 被调用且收到 `-t ...:<HEAD-sha>`；未知 flag 退出 2。
  - ✅ 2026-12-28 完成。/tmp/jupiter-a7-repo 临时仓 + /tmp/jupiter-a7-bin 假 docker 四场景：干净树 exit 0 末行 OK；脏树无 flag exit 1 且假 docker 未被调；脏树 --allow-dirty 假 docker 收到 `-t ...:<HEAD短sha>` 且 WARN 打印；未知 flag exit 2。测试脚本留 /tmp 未固化为仓库文件（任务允许二选一）。
  - 预期：三场景断言稳定，不依赖真实 docker/网络；测试脚本只放系统临时目录或 `/tmp`，不在仓库内新增测试文件（除非评审决定固化为 `scripts/buildx-push.test.sh`，可作为本任务产物）。
  - 验证：保存三场景命令与输出摘要；若固化为脚本，`bash scripts/buildx-push.test.sh` 退出码 0。
- [x] 1.8 镜像构建与推送边界：本 change 只做本地/交叉构建验证，不执行 `--push`、不操作九江集群；确需推送 Harbor 必须由用户在 apply 收尾时明确批准。
  - ✅ 2026-12-28 完成。改动过的 7 个 Dockerfile 全部本地 arm64 `docker build` 成功（tag jupiter-smoke:<svc>），未执行 --push、未碰集群；每镜像运行层冒烟（state-sync image OK / seat-router·agy-shell·seat-ledger·seat-agent·assistant-adapter runtime deps OK / web-console HEALTHCHECK 语法内建）。注记：linux/amd64 交叉构建（发布脚本默认平台）留待 apply 期真机执行；未构建项无。
  - 预期：每个改动 Dockerfile 至少一次成功 `docker build`（arm64 本机或 buildx linux/amd64），失败项如实记录为未验证。
  - 验证：apply 验证报告列出镜像名、tag（HEAD sha）、构建结果与冒烟输出；未构建项标 DEFERRED。

## 2. k8s 韧性基线

- [x] 2.1 三个双副本工作负载补 PDB：在 `deploy/k8s/seat-router.yaml`、`deploy/k8s/assistant-adapter.yaml`、`deploy/k8s/web-console.yaml` 各追加 `apiVersion: policy/v1`、`kind: PodDisruptionBudget`，metadata.name 与 Deployment 同名、`namespace: <NAMESPACE>`、labels 复用 `app.kubernetes.io/name: <svc>` 与 `app.kubernetes.io/part-of: jupiter`，`spec.selector.matchLabels` 与 Deployment Pod 标签一致，`spec.minAvailable: 1`。
  - ✅ 2026-12-28 完成（worktree 提交 dd9f282）。PDB 追加在各 yaml 末尾，selector 与 Deployment matchLabels 经 python 逐对象比对逐字一致。验证注记：`kubectl apply --dry-run=client` 本机 kubectl 二进制存在但无集群连接（openapi download 走 API discovery 被拒），已按任务预案以 python yaml.safe_load_all 全目录解析通过替代；client/server dry-run 待九江真机补（归 4.5）。
  - 预期：每个 PDB 选中本 Deployment 的两个 Pod；自愿中断一次最多驱逐一个，维护期至少一个副本可用；模板仍只含 `<NAMESPACE>` 占位符，无真实集群值。
  - 验证：`grep -n "PodDisruptionBudget" deploy/k8s/{seat-router,assistant-adapter,web-console}.yaml` 三处命中；`kubectl apply --dry-run=client -f deploy/k8s/seat-router.yaml -f deploy/k8s/assistant-adapter.yaml -f deploy/k8s/web-console.yaml` 退出码 0（本机有 kubectl 时）；`--dry-run=server` 接受 PDB 为真机项（任务 4.5）。
- [x] 2.2 seat-ledger 增加 startupProbe：在 `deploy/k8s/seat-ledger.yaml` 容器探针段（livenessProbe 之前）加 `startupProbe`：`httpGet.path: /health/live`、`port: http`，`periodSeconds: 10`、`timeoutSeconds: 3`、`failureThreshold: 30`、`successThreshold: 1`；保留现有 liveness/readiness 不变。
  - ✅ 2026-12-28 完成（提交 dd9f282）。已核对 `services/seat-ledger/src/routes/health.ts:30` `app.get('/health/live', ...)` 恒 200 不触库；现有 liveness/readiness 零改动（diff 纯插入）。YAML 语法经 python safe_load 校验；kubectl client dry-run 本机无集群不可用（同 2.1 注记）。
  - 预期：迁移未完成、端口未监听期间 startupProbe 失败但 kubelet 不并发执行 liveness；300 秒内 listen 后 startupProbe 成功，既有探针接管；超过 300 秒仍失败才重启容器。
  - 验证：YAML 语法经 `kubectl apply --dry-run=client -f deploy/k8s/seat-ledger.yaml`；与 `services/seat-ledger/src/routes/health.ts` 核对 `/health/live` 为真实 GET 路由且恒 200；真机迁移窗口抽验列为 4.5。
- [x] 2.3 维护窗口与单副本取舍文档：在 `deploy/k8s/README.md` 适当章节（建议「部署顺序」之后或「边界与遗留」内）新增「PodDisruptionBudget 与维护窗口」小节，说明三双副本 `minAvailable: 1` 语义、seat-ledger/seat-agent/in-cluster PG/Redis 单副本不套 PDB 的原因（阻断 drain 或虚假零中断保证）、seat-ledger Recreate 启动重跑幂等迁移的预期中断、drain 前确认无在途台账写入的操作顺序，以及 startupProbe 300 秒口径与可调位置；登记「PDB 未配 pod 反亲和，同节点两副本会使 drain 等待重建」为已知限制。
  - ✅ 2026-12-28 完成（提交 dd9f282）。新小节「## PodDisruptionBudget 与维护窗口（harden-delivery-baseline）」位于部署顺序第 6 步之后（README 177 行起），六个子节全覆盖；占位符清单注明本小节无新增占位符；「确认无在途台账写入」如实写明仓库无专用停写命令、指向第 5 步 port-forward 观测与现场渠道管理，未发明新命令。
  - 预期：README 每个新占位/字段（若有）进入既有「占位符替换清单」或明确说明无新增占位；不虚构真机验证结论。
  - 验证：`grep -n "PodDisruptionBudget\|startupProbe\|维护窗口" deploy/k8s/README.md` 命中；链接的文件名/探针路径真实存在。
- [x] 2.4 模板一致性复核：核对三个 PDB selector 与各自 Deployment `spec.template.metadata.labels` 逐字一致，namespace 占位与同文件 Secret/ConfigMap 一致；确认未给 seat-ledger、seat-agent、postgres-redis-incluster 添加 PDB。
  - ✅ 2026-12-28 复核通过：三组 selector/matchLabels 逐字一致（均为单键 app.kubernetes.io/name）；namespace 均为 `<NAMESPACE>` 占位与同文件资源一致；`grep -rl "kind: PodDisruptionBudget" deploy/k8s/ | wc -l` 输出 3，单副本 workload 无 PDB。整目录 schema 校验以 python safe_load_all 替代（本机 kubectl 无集群连接）。
  - 预期：`kubectl apply --dry-run=client -f deploy/k8s/`（整目录）无 schema 错误；PDB 数量恰为 3。
  - 验证：`grep -rl "kind: PodDisruptionBudget" deploy/k8s/ | wc -l` 输出 `3`。

## 3. 工程卫生

- [x] 3.1 重写根 README「目录结构」：替换 `README.md` 约 20-35 行的 POC 期目录树为当前布局，逐项给一句话职责：`pocs/`、`services/`（agy-shell、seat-agent、seat-router、seat-ledger、assistant-adapter）、`shared/`（contracts、admission、ledger-client）、`web/console`、`deploy/k8s` 与 `deploy/scripts`、`openspec/`、`scripts/verify-all.sh`、`docs/`；同步修正正文里与现状冲突的表述（如「新增 POC 直接加编号目录」可保留历史定位，但仓库整体描述需反映平台化现状）。
  - ✅ 2026-12-28 完成（提交 159ac86）。目录树重写并新增 deploy/docker、lint 条目；仓库定位改写为坐席池化平台表述、POC 索引补 03 行；逐条 `test -e` 全部存在；`grep 暂空` 无命中；新增「验证」小节命令与 verify-all.sh 头注释实际入口一致，`npx openspec validate harden-delivery-baseline --strict` 实测 valid。
  - 预期：目录树中每个路径真实存在；不再出现「shared/（暂空）」；README 命令与 `scripts/verify-all.sh` 实际入口一致（根 `npm ci`、`bash scripts/verify-all.sh`、`npx openspec validate <change> --strict`），不引用不存在的脚本。
  - 验证：逐条 `test -e <path>` 核对目录树路径；`grep -n "暂空" README.md` 无命中；按 README 验证段在仓库根可直接复制执行（openspec 命令用本 change 名）。
- [x] 3.2 中性化 8 个跟踪文件的他人机器路径：对 `docs/superpowers/plans/2026-12-22-add-agy-runtime.md`、`2026-12-22-add-assistant-adapter-phase1.md`、`2026-12-22-add-platform-foundation.md`、`2026-12-22-add-seat-ledger.md`、`2026-12-23-add-assistant-adapter-phase2.md`、`2026-12-23-add-seat-pool-scheduling-group1.md`（2 处）做前缀机械替换：把匹配 `/Users/ka[x]in/00[.]github-private/Jupiter` 的原机器前缀统一改为 `<仓库根>`，保留其后 `.worktrees/<task>` 等后缀与全部技术内容；`services/seat-router/README.md:323` 现行的他人机器绝对 `cd` 命令改为 `cd "$(git rev-parse --show-toplevel)"` 或「在仓库根执行」；`pocs/03-agy-shell/evidence/test-output.txt:4` 脱敏注记改为「路径脱敏：原机器用户主目录 → ~」，不动证据数据行。
  - ✅ 2026-12-28 完成（提交 159ac86）。按 review-notes 死判据警告弃用 `/Users/ka[x]in/` 口径，以通用口径 grep 清单（7 文件 8 处）+ 人工核对 seat-router README 与 test-output.txt 两处执行；另将本 change 工件 review-notes.md:20 引用的完整泄露字面量一并脱敏（第 9 文件，tasks 3.2 预期「本 change 自己的工件不写入完整泄露字面量」的落实）。验收：`git grep -nE '/Users/[A-Za-z0-9._-]+/00[.]github-private'` 与 `git grep -n '/Users/kaixin'` 双口径均无输出。
  - 预期：历史决策、命令参数、验收标准零改写；8 个文件之外无误伤；本 change 自己的工件不写入完整泄露字面量（复查命令用正则字符类形式）。
  - 验证：`git grep -nE '/Users/ka[x]in/00[.]github-private'` 无输出（正则可匹配原串而命令文本不含完整字面量）；`git grep -nE '/Users/[A-Za-z0-9._-]+/00[.]github-private'` 无输出；`git diff --stat` 恰含预期 8 文件（外加本 change 目录新增文件）。
- [x] 3.3 落地 lint 基线（Biome 裁决见 design D7）：根 `package.json` 增加 `@biomejs/biome` devDependency 与 `"lint": "node scripts/lint-baseline.mjs"`、`"lint:raw": "biome lint"`；新增根 `biome.json`（recommended 规则、关闭 formatter 写回路径、includes 限定 services/shared/web-console TS 与必要 mjs，排除 dist/node_modules/pocs/docs/openspec/.worktrees）；新增 `scripts/lint-baseline.mjs`（运行 Biome JSON reporter，按 `(file,rule)` 聚合计数，与 `lint/baseline.json` 比对：基线内豁免、基线外 error 或计数增长退出 1，支持 `--update` 重写快照）；首次运行生成入库 `lint/baseline.json` 与 `meta.burndown` 前三类规则分期说明（可放 `lint/README.md`，若新增 README 仅限 lint 目录）。
  - ✅ 2026-12-28 完成（提交 1385afb）。Biome 2.6.12；实现偏差注记：2.x deprecate `linter.rules.recommended`，改用 `preset: "recommended"`（design D7 建议字段按装后实际 CLI 校准，属任务授权范围）；基线 18 条 (file,rule) 23 条 error 入库，前三类（useSemanticElements 9 / noAssignInExpressions 5 / useExhaustiveDependencies 4）与分期修复登记在 lint/README.md；`--update` 无变化时实测零 diff。
  - 预期：主检出（apply 分支）`npm install` 更新根 package-lock 后 `npm run lint` 退出码 0 并打印豁免/新增计数；不运行全仓 format --write，不做风格重写，存量问题只进基线。
  - 验证：`npm run lint` 退出码 0；人为在任一纳入范围文件加一条新的 recommended error（如未使用变量）后 `npm run lint` 退出 1 且输出定位，还原后恢复 0；`node scripts/lint-baseline.mjs --update` 仅在计数下降或首轮生成时产生快照 diff。
- [ ] 3.4 CI 增加 lint job（可选，apply 时经用户确认启用）：在 `.github/workflows/ci.yml` 增 `lint` job（ubuntu-latest、setup-node 22、`npm ci --no-audit --no-fund` 根依赖、`npm run lint`），与现有 `verify` job 并列；若担心 Actions 分钟数，可设为 `pull_request` only 或暂时 `continue-on-error: false` 但不合并红色 CI。
  - ⏸ 本实施轮未启用（本轮简报范围未含 CI job，design D7 定级 SHOULD；待 apply 时用户按 Actions 分钟数确认）。`npm run lint` 本地已绿（4.3），启用时只需加 workflow 段。
  - 预期：PR/push 时 lint job 与 verify-all 独立运行，失败可见；不改动 verify-all.sh 既有步骤。
  - 验证：YAML 语法经 actionlint（若本机已有）或 GitHub 运行；`npm run lint` 本地先绿。
- [x] 3.5 移除 seat-router 未使用依赖 ipaddr.js：在 `services/seat-router` 执行 `npm uninstall ipaddr.js`（自动更新 package.json 与 package-lock.json）；把 `test/unit/source-ip.test.ts:37` 注释中的「ipaddr.js 的标准字符串」改写为不含包名的表述；不修改 `shared/admission/package.json`（该包真实使用 ipaddr.js）。
  - ✅ 2026-12-28 完成（提交 1385afb）。`npm ci`/`npx vitest run`（23 文件 348 用例）/`tsc --noEmit` 全绿（worktree 首轮需先按 verify-all 同序构建三个 shared 包 dist，属脚本头注释写明的环境前置，非测试缺陷）；`grep -rn "ipaddr" src test package.json` 归零，package-lock 剩余 3 处字样均为任务明令保留项（shared/admission 清单、proxy-addr 传递依赖、node_modules 解析块）；shared/admission 依赖未动。lock 副产物：npm uninstall 顺带把 shared/contracts 的 devDeps 快照同步进 seat-router 锁（原锁与 contracts 实际 manifest 脱节的既有事实修正，已在提交 message 注明）。
  - 预期：seat-router package.json dependencies 与本服务 lock 不再有直接 ipaddr.js 条目；`shared/admission` 与根依赖树中的 ipaddr.js 保留；无任何 src/test import 断裂。
  - 验证：`cd services/seat-router && npm ci --no-audit --no-fund && npx vitest run && node_modules/.bin/tsc --noEmit` 全绿；`grep -rn "ipaddr" services/seat-router/src services/seat-router/test services/seat-router/package.json` 无命中；`bash scripts/verify-all.sh` 全绿。
- [ ] 3.6 seat-router 关键模块补 characterization 单测（后置任务）：在 add-seat-dispatch 与 complete-capacity-runtime 均合入 master 并 rebase 后，为 `src/scheduling/dispatch-service.ts`（取消、超时、上游错误分类、unavailable 分支与 outcome 形状）、`src/scheduling/identity-service.ts`（身份/策略输入校验、重复 id、非法渠道、快照 null/空字段映射）、`src/capacity/capacity-routes.ts`（admin/ops 鉴权、参数 400/422、404/409 错误映射，用 fastify inject + fake deps，不依赖真 PG）补纯单测。
  - ⏸ BLOCKED-ON-合并序（简报明确本轮不做）：本轮实施期间 master 已前进 7 提交（complete-ledger-pipeline 等），rebase 后由后续会话按本条执行。
  - 预期：只加测试文件与必要的测试导出，不改运行时行为；不断言在途 change 正在重写的内部实现（如行锁 SQL 文本）；新增用例在 rebase 后全绿，与在途特性的新测试不重复冲突。
  - 验证：`cd services/seat-router && npx vitest run` 通过数较基线只增不减，`node_modules/.bin/tsc --noEmit` 退出码 0；覆盖率（若可用 `npx vitest run --coverage`，不为此新增依赖）显示目标分支有新增覆盖；冲突时以在途 change 为准并在任务注记丢弃的重复用例。

## 4. 验证

- [x] 4.1 OpenSpec strict 校验：仓库根执行 `npx openspec validate harden-delivery-baseline --strict`，按报错自修至输出 `Change 'harden-delivery-baseline' is valid`；不使用 `--all`，不执行 archive。
  - ✅ 2026-12-28 实测输出 `Change 'harden-delivery-baseline' is valid`（退出码 0，未用 --all，未 archive）。
  - 预期：proposal 含 Why（50-1000 字符）/What Changes/Capabilities（New: engineering-baseline；Modified: k8s-deployment）与原样闸门；tasks 四组齐全且每条为 checkbox；两个 spec delta 每个 Requirement 正文 ≤500 字符、至少一个恰好四个 `#` 的 `#### Scenario:` 含 WHEN/THEN；engineering-baseline 含 ≥50 字符中文 Purpose。
  - 验证：命令退出码 0；若 strict 对新 capability 要求 delta 标题，采用 `# Spec Delta` + `## ADDED Requirements`（archive 时同步为主 spec 的 `## Requirements`），并在最终报告说明。
- [x] 4.2 全仓回归：仓库根执行 `bash scripts/verify-all.sh`，覆盖根 npm ci、三个 shared 包构建、九个包 typecheck/test 与 audit；ipaddr 卸载与 lint 改动后必须重跑。
  - ✅ 2026-12-28 退出码 0：shared×3 + services×5 + web/console 九包 typecheck/test 全 OK，audit 无漏洞。通过摘要已存 /tmp/jupiter-verify-all.log（包×类型矩阵见脚本汇总段）。
  - 预期：脚本退出码 0，输出末尾为全量通过汇总；seat-ledger 无单测时 passWithNoTests 绿灯属预期。
  - 验证：保存通过包数/用例数摘要供收尾报告；audit 步骤需公网 npmjs registry，受限网络失败时按脚本头说明标注环境限制，不伪造结果。
- [x] 4.3 lint 基线自验：执行 `npm run lint` 与 `npm run lint:raw`（后者仅人工查看，不作为门禁），确认基线快照与当前诊断一致；按 3.3 的增删诊断自验包装脚本门禁有效并还原实验改动。
  - ✅ 2026-12-28 自验三步过：`npm run lint` 退出 0 → 注入基线外 error（noAssignInExpressions 于 seat-router/version.ts 实验点）退出 1 且输出 `[新增] <file> <rule> 现有 1 / 基线 0` → 还原后恢复 0。注记：任务建议的「未使用变量」在 Biome recommended 下为 warning 级不触发门禁，实验改用 error 级规则完成（已写进 lint/README.md）。lint:raw exit 1 属存量基线豁免形态，仅人工查看。
  - 预期：`npm run lint` 退出码 0；`lint/baseline.json` 随本 change 入库且含生成时间、Biome 版本、`(file,rule,count)` 与 burndown 说明。
  - 验证：`git status -- lint/baseline.json scripts/lint-baseline.mjs biome.json package.json package-lock.json` 显示预期新增/修改。
- [x] 4.4 改动范围与卫生核对：`git status --porcelain` 与 `git diff --stat` 确认改动只落在本 proposal 的 Impact 清单（services/web/deploy/根文档/openspec 本目录/根 lint 文件），无凭据、无 `.env`、无 `node_modules`、无 `.worktrees` 内容入库；无全仓格式化导致的大规模无关 diff。
  - ✅ 2026-12-28 核对：`git diff --name-only 20a3aa4..HEAD`（merge-base 口径）= 38 文件 +982/−142，逐条对应 tasks 编号，全部在 Impact 清单内。注记：`master..HEAD` 双点 diff 会把 master 上并行会话新合入的 7 提交反向计入（87 文件假象），核对范围必须用 merge-base。凭据 grep 命中行均为 README 描述文字与占位符骨架，无真实凭据；无 .env/node_modules/.worktrees 入库。worktree 内他者未跟踪文件 services/seat-router/src/version.ts（空文件）未纳入任何提交。
  - 预期：`git diff --stat` 中每个被改文件可对应到 tasks 编号；根 README 与 8 个路径文件之外的文档改动仅限必要注释。
  - 验证：`git diff --name-only` 逐条与 tasks 对照；`git grep -niE '(password|token|secret)' -- deploy/k8s` 的命中行人工逐行确认值均为 `<...>` 占位符或空骨架，无真实凭据。
- [ ] 4.5 真机/集群项清单（DEFERRED，需用户明确批准）：`docker buildx imagetools inspect` 联网取 digest、六个镜像实际 `docker build`、可能的 `--push`、`kubectl apply --dry-run=server -f deploy/k8s/`、PDB 被集群接受、seat-ledger startupProbe 在真实迁移期间的行为抽验、九江集群 `kubectl apply` 与部署顺序冒烟，均不在本立项阶段执行。
  - 📌 2026-12-28 实施轮现状更新：经巡检放行，其中「联网取 digest」与「本地 docker build（arm64，不 push）」已在本轮执行完毕（见 1.5/1.8 注记）；仍 DEFERRED 的为：linux/amd64 交叉构建、`--push` 推 Harbor、`kubectl apply --dry-run=server`、PDB 集群接受、startupProbe 真实迁移窗口抽验、九江集群 apply 与部署顺序冒烟。本机 kubectl 无集群连接，client dry-run 亦未跑成（以 python safe_load_all 语法校验替代，见 2.1 注记）。
  - 预期：tasks 与验证报告对未执行项显式标注 DEFERRED 与归属（九江真机/用户批准的 apply 窗口），不把 client dry-run 或 YAML 审查标成 server 验证。
  - 验证：apply 收尾时若获真机窗口，补命令输出与日期；未获窗口则在 change 验证报告保留未验证清单。
- [ ] 4.6 合并纪律与收尾：批准 apply 后按全局 AGENTS.md 在 `.worktrees/harden-delivery-baseline` 工作，小步提交；收尾 rebase 最新 master（重点复核 seat-router/seat-agent Dockerfile 与在途 change 的冲突、C5 的后置顺序），重跑 4.1-4.3 后合并回 master 并推送；按全局 AGENTS.md 单独执行 `cd <主检出绝对路径>` 并 `pwd` 确认切回主检出（该命令必须成功，且不能与删除 worktree 串在同一条 `&&` 链），再执行 `git worktree remove .worktrees/harden-delivery-baseline`，最后删除任务分支。
  - 📌 2026-12-28 实施轮注记：本会话按简报「不合并——合并门由巡检执行」止于本地提交（8 个提交，未 push）。合并注意事项补充：实施期间 master 已前进 7 提交（complete-ledger-pipeline 等，merge-base 仍 20a3aa4），rebase 时重点核对 shared/contracts 与 seat-ledger 侧改动是否触碰根 package-lock 与各服务 manifest（核对时点两清单未变，Dockerfile 根锁安装不受影响）；rebase 后必须重跑 4.1-4.3 与 4.2。
  - 预期：不在可能失败的复合命令里删除当前 worktree；`git worktree list` 无本任务条目；master 上 verify-all、lint、openspec validate 全绿。
  - 验证：合并后 master 复核 4.1 命令输出 valid；清理步骤逐条符合全局纪律。
