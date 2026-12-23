# add-k8s-deployment Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为九江内网 k8s 产出五组件（seat-router/seat-ledger/seat-agent/agy-shell/web-console）的镜像构建与部署交付物。

**Architecture:** 新增 `services/seat-ledger/` 构建文件（多阶段 Dockerfile + 启动垫片）、`deploy/docker/web-console.Dockerfile`（根 workspaces 构建 + nginx 托管）、`deploy/scripts/buildx-push.sh`（amd64 交叉构建）、`deploy/k8s/` 模板组（四组件 Deployment/Service/ConfigMap/Secret + migrate Job + 可选 in-cluster PG/Redis + README）。

**Tech Stack:** Docker buildx（linux/amd64）、node:22-slim / node:22-bookworm-slim / nginxinc/nginx-unprivileged:stable-alpine 官方镜像、kubectl + yamllint 校验。

**Spec:** openspec/changes/add-k8s-deployment/specs/k8s-deployment/spec.md（六 Requirement）；设计决策见 design.md D1–D8。

## Global Constraints

- 禁改：services/ 行为代码（seat-ledger 仅新增构建文件）、web/、shared/、根 package.json 与根 package-lock.json、openspec 其他 change、.superpowers/、pocs/。
- 不新增 npm 依赖；镜像构建只读根锁文件。
- Secret 模板全占位符（`stringData`），禁提交真实凭证、令牌、内网地址。
- 镜像 tag 一律 `<REGISTRY>/<PROJECT>/<service>:<GIT_SHA>`，禁 latest。
- 基础镜像只取官方源（约束 C3）。
- 探针端点以源码为准：router/ledger `/health/live`、`/health/ready`（3000/3100）；seat-agent `/healthz`（8790）；console TCP 8080。
- 文案语言 zh-CN；commit message 标题一行一件事，正文分点。
- 小步提交到 add-k8s-deployment 分支；不合并不推送不归档。

## File Structure

```
services/seat-ledger/Dockerfile.dockerignore   # 上下文裁剪（同 seat-agent 模式）
services/seat-ledger/docker/start.mjs          # 启动垫片：loadConfig → startLedgerServer
services/seat-ledger/Dockerfile                # 五阶段（D1）
deploy/scripts/buildx-push.sh                  # 五镜像交叉构建（Task 2）
deploy/docker/web-console.Dockerfile           # console 镜像（D6）
deploy/k8s/00-namespace.yaml                   # 命名空间
deploy/k8s/seat-router.yaml                    # Deployment+Service+ConfigMap+Secret+Job
deploy/k8s/seat-ledger.yaml                    # Deployment+Service+ConfigMap+Secret
deploy/k8s/seat-agent.yaml                     # Deployment+Secret（initContainer 灌运行树）
deploy/k8s/web-console.yaml                    # Deployment+Service+ConfigMap（无 Secret）
deploy/k8s/postgres-redis-incluster.yaml       # 仅试点
deploy/k8s/README.md                           # 部署顺序 + 占位符清单
openspec/changes/add-k8s-deployment/verification-report.md  # Task 8
```

---

### Task 1: seat-ledger Dockerfile 三件套

**Files:** Create `services/seat-ledger/Dockerfile.dockerignore`、`services/seat-ledger/docker/start.mjs`、`services/seat-ledger/Dockerfile`

**Interfaces:** Produces 镜像 `seat-ledger:<sha>`，入口 `node docker/start.mjs`，监听 `$PORT`（默认 3100）。

- [ ] Step 1: 写 dockerignore（同构 seat-agent：只放行本服务 src/migrations/package*.json/tsconfig、shared/contracts、shared/ledger-client）
- [ ] Step 2: 写 start.mjs（`import { loadConfig } from '../dist/config.js'` 相对解析为包内 dist；经 `npm run build` 后实际路径 `./dist/config.js`，以 docker/ 目录为 CWD 需要写成 `../dist/config.js`——以最终 CMD 的 CWD=包根为准用 `./dist/...`，启动文件放 docker/ 下、CMD 用 `node docker/start.mjs`，import 写 `../dist/config.js`）
- [ ] Step 3: 写 Dockerfile 五阶段（contracts-build→ledger-client-build→build→runtime-deps→runtime），USER node，HEALTHCHECK `/health/ready`，EXPOSE 3100
- [ ] Step 4: 验证构建（合并进 Task 6 冒烟，此处先 `docker build` dry 结构自查：阶段名、COPY 路径与 dockerignore 放行集一致）
- [ ] Step 5: Commit `feat: seat-ledger 生产镜像 Dockerfile`

### Task 2: buildx-push.sh

**Files:** Create `deploy/scripts/buildx-push.sh`

**Interfaces:** `JUPITER_REGISTRY`、`JUPITER_PROJECT` 必填；`JUPITER_PUSH=1` 或 `--push` 推送；`JUPITER_PLATFORM` 默认 linux/amd64。服务名→Dockerfile 映射：seat-router/seat-ledger/seat-agent/agy-shell → `services/<svc>/Dockerfile`，web-console → `deploy/docker/web-console.Dockerfile`。

- [ ] Step 1: 写脚本（set -euo pipefail；用法/服务白名单/变量校验→报错退出 1；tag 无 latest 分支；cd 到仓库根；buildx 输出 tag）
- [ ] Step 2: `bash -n deploy/scripts/buildx-push.sh` 通过；有 shellcheck 则跑 shellcheck -S error
- [ ] Step 3: Commit `feat: 五镜像 buildx 交叉构建脚本`

### Task 3: web-console Dockerfile

**Files:** Create `deploy/docker/web-console.Dockerfile`

**Interfaces:** Produces 镜像 `web-console:<sha>`，静态根 `/usr/share/nginx/html`，8080。

- [ ] Step 1: 写 Dockerfile（build 层：COPY 根 package.json/package-lock.json + shared/contracts、shared/ledger-client、web/console 三 workspace package.json → `npm ci --workspace @jupiter/contracts --workspace @jupiter/console` → `npm run build -w @jupiter/contracts` → ARG VITE_API_MODE=live → `npm run build -w @jupiter/console`；runtime 层：nginx-unprivileged COPY dist）
- [ ] Step 2: 结构自查（构建不写仓库文件、ARG 只在 build 层生效）
- [ ] Step 3: Commit `feat: web-console nginx 托管镜像 Dockerfile`

### Task 4: deploy/k8s 模板（五文件 + namespace）

**Files:** Create `deploy/k8s/00-namespace.yaml`、`seat-router.yaml`、`seat-ledger.yaml`、`seat-agent.yaml`、`web-console.yaml`、`postgres-redis-incluster.yaml`

**Interfaces:** 镜像占位 `<REGISTRY>/<PROJECT>/<service>:<GIT_SHA>`；命名空间 `<NAMESPACE>`；标签统一 `app.kubernetes.io/part-of: jupiter` + `app.kubernetes.io/name: <svc>`。

- [ ] Step 1: 00-namespace.yaml（`name: <NAMESPACE>`）
- [ ] Step 2: seat-router.yaml（Deployment replicas=2、探针 live/ready、ConfigMap：PORT/TRUSTED_PROXY_CIDRS/NODE_ENV、Secret stringData：DATABASE_URL/REDIS_URL/ADMIN_TOKENS/OPS_TOKENS、migrate Job restartPolicy=Never command=["npm","run","migrate"]）
- [ ] Step 3: seat-ledger.yaml（replicas=1、探针同上端口 3100、ConfigMap：PORT/HUNG_TIMEOUT_MS/HUNG_SCAN_INTERVAL_MS/RECONCILIATION_DIFF_THRESHOLD_PCT、Secret：DATABASE_URL/ADMIN_TOKENS/OPS_TOKENS；注释：启动自动迁移、多副本并发迁移未验证）
- [ ] Step 4: seat-agent.yaml（replicas=1 标注按池节点、initContainer `agy-shell` 镜像 `cp -a /srv/services/agy-shell/. /seed/`、emptyDir `/srv/services/agy-shell`、hostPath `/data/identities` 与 `/opt/agy:ro`、Secret：AGENT_SERVICE_TOKEN + GE 凭证挂载 `/etc/jupiter/ge` + `GOOGLE_APPLICATION_CREDENTIALS`；注释警示：未配置 token 强制回环监听、运行树灌入未经端到端实测）
- [ ] Step 5: web-console.yaml（replicas=2、TCP 探针 8080、ConfigMap nginx.conf：SPA try_files + `/admin/v1/` proxy_pass `http://seat-router.<NAMESPACE>.svc.cluster.local:3000`、runAsNonRoot 安全上下文、注释：无 Secret 及原因）
- [ ] Step 6: postgres-redis-incluster.yaml（StatefulSet×2 + PVC + Secret，文件头「仅试点」横幅注释）
- [ ] Step 7: Commit `feat: 五组件 k8s 部署模板`

### Task 5: deploy/k8s/README.md

**Files:** Create `deploy/k8s/README.md`

- [ ] Step 1: 写 README（部署顺序六步；逐文件占位符清单表：文件/字段/取值来源；未实测清单：运行树 initContainer、真实 agy 链路、E1/E2 五项；assistant-adapter 待办注记；构建命令示例）
- [ ] Step 2: 对照全部模板 grep `<` 核对占位符全覆盖
- [ ] Step 3: Commit `docs: deploy/k8s 部署顺序与占位符清单`

### Task 6: seat-ledger 镜像构建 + 容器冒烟

- [ ] Step 1: `JUPITER_REGISTRY=local.test JUPITER_PROJECT=jupiter deploy/scripts/buildx-push.sh seat-ledger`（--load）
- [ ] Step 2: `docker compose -f services/seat-ledger/compose.yaml up -d` 起本地 PG；等 healthy
- [ ] Step 3: 一次性容器 `--network` 接 compose 网络，注入 DATABASE_URL/ADMIN_TOKENS，node fetch `/health/live` 断言 200
- [ ] Step 4: Docker 不可用时跳过并在验证报告登记「待本机 Docker 恢复后补」
- [ ] Step 5: Commit（如有 Dockerfile 修正）`fix: seat-ledger 镜像冒烟修正`

### Task 7: 全量验证

- [ ] Step 1: `yamllint -d relaxed deploy/k8s/*.yaml`
- [ ] Step 2: `kubectl apply --dry-run=client --validate=false -f` 逐文件（00-namespace 起）
- [ ] Step 3: 脚本负路径三连：缺 REGISTRY、未知服务、latest 尝试 → 均非零退出
- [ ] Step 4: `npx openspec validate add-k8s-deployment --strict`
- [ ] Step 5: `git status` 核对禁改清单零触碰

### Task 8: verification-report.md

- [ ] Step 1: 写报告（实测/未实测分册、命令输出摘要、占位符清单、遗留项）
- [ ] Step 2: Commit `docs: add-k8s-deployment 验证报告`

## Review Focus

- 占位符泄漏：任何模板出现真实 IP/域名/密钥形态字符串即失败 → Task 7 Step 5 `git diff --stat` + grep 复查。
- 探针路径漂移：模板健康路径必须逐一对回源码路由 → Task 4 各 Step 的源码对照（routes 文件已核：router `src/health/routes.ts:56,58`，ledger `src/routes/health.ts`，agent `src/server.ts:223`）。
- 构建上下文错误：五个 Dockerfile 全部要求 context=仓库根，脚本与文档必须写死仓库根调用 → Task 2 Step 1。
- symlink 布局破坏：镜像内 `/srv`（agent 系）与 `/app`（router）布局不可混用，ledger 用 `/srv` → Task 1 Step 3。
- README 漏占位符：新增模板字段未入替换清单 → Task 5 Step 2 grep 核对。
