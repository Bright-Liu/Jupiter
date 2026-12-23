# add-k8s-deployment 任务清单

> 约定：每项「预期」是验收判据。全部任务无外部阻塞，可在本机完成；不合并、不推送、不归档。

## 1. seat-ledger 生产镜像

- [x] 1.1 新增 `services/seat-ledger/Dockerfile.dockerignore`：上下文裁剪到本服务源文件、migrations 与 `shared/contracts`、`shared/ledger-client`，排除 node_modules/dist/测试产物。预期与 seat-agent 的 dockerignore 同构。
- [x] 1.2 新增 `services/seat-ledger/docker/start.mjs` 启动垫片：`loadConfig(process.env)` → `startLedgerServer(config)`，不碰 `src/`、不新增 npm 依赖。预期文件仅 5 行左右，只 import dist 产物。
- [x] 1.3 新增 `services/seat-ledger/Dockerfile`：contracts 构建 → ledger-client 构建 → 服务构建（npm ci 含 dev + tsc）→ runtime-deps（三处 --omit=dev）→ 非 root 运行层；HEALTHCHECK 用 `/health/ready`；CMD `node docker/start.mjs`。预期与 seat-agent Dockerfile 同构，`/srv` 布局维持 `file:` 相对 symlink 成立。

## 2. 交叉构建发布脚本

- [x] 2.1 新增 `deploy/scripts/buildx-push.sh`：支持 `seat-router|seat-ledger|seat-agent|agy-shell|web-console`，`--platform linux/amd64`，tag=`$JUPITER_REGISTRY/$JUPITER_PROJECT/<service>:$(git rev-parse --short HEAD)`，缺变量即报错退出，无 latest 分支，`--push` 开关控制推送。预期 `bash -n` 通过、`shellcheck` 无 Error 级问题（本机有 shellcheck 时）。

## 3. web-console 镜像

- [x] 3.1 新增 `deploy/docker/web-console.Dockerfile`：仓库根上下文，`npm ci --workspace @jupiter/contracts --workspace @jupiter/console`（只读根锁文件）→ 构建 contracts → `VITE_API_MODE=live` 构建产物 → `nginxinc/nginx-unprivileged:stable-alpine` 托管 dist。预期构建层不写仓库内任何文件。

## 4. deploy/k8s 模板

- [x] 4.1 新增 `deploy/k8s/00-namespace.yaml` 与 `deploy/k8s/seat-router.yaml`（Deployment 2 副本 + Service + ConfigMap + Secret + migrate Job）。预期探针 `/health/live`、`/health/ready` 与源码路由一致，Secret 全占位。
- [x] 4.2 新增 `deploy/k8s/seat-ledger.yaml`（Deployment 1 副本 + Service + ConfigMap + Secret）。预期探针对齐、资源初值标注待压测校准、注明启动自动迁移与多副本风险。
- [x] 4.3 新增 `deploy/k8s/seat-agent.yaml`（Deployment 按池节点 + initContainer 灌 agy-shell 运行树 + hostPath 身份卷/agy 发布物只读卷 + Secret）。预期标注「运行树灌入方案未经端到端实测」，`AGENT_SERVICE_TOKEN` 缺失即 127.0.0.1 监听的警示写在注释里。
- [x] 4.4 新增 `deploy/k8s/web-console.yaml`（Deployment + Service + ConfigMap nginx.conf：SPA 回落 + `/admin/v1/` 反代 seat-router）。预期无需 Secret，注释说明原因。
- [x] 4.5 新增 `deploy/k8s/postgres-redis-incluster.yaml`：StatefulSet + PVC + Secret，标注「仅试点」，单副本。预期 README 与文件内注释双重标注，主路径仍是现场提供 PG/Redis。
- [x] 4.6 新增 `deploy/k8s/README.md`：部署顺序（namespace/Secret → 数据库可达性 → migrate Job → Deployments → 冒烟）与逐文件占位符替换清单。预期每个 `<...>` 占位符都入清单并注明取值来源，未实测项集中列出。

## 5. 验证

- [x] 5.1 模板校验：全部 yaml 过 `kubectl apply --dry-run=client --validate=false` 与 `yamllint`。预期两类校验都通过，失败即修模板。
- [x] 5.2 seat-ledger 镜像冒烟：`deploy/scripts/buildx-push.sh seat-ledger`（--load）构建成功，起一次性容器（外部 PG 占位不可达时预期 fail-fast），再以本地 compose PG 为依赖起容器探活 `/health/live` 200。预期构建与探活都成功；Docker 不可用则登记「待本机 Docker 恢复后补」。
- [x] 5.3 脚本负路径验证：缺 `JUPITER_REGISTRY`、未知服务名、latest 注入尝试均非零退出。预期三个负路径全部按设计拒绝。
- [x] 5.4 `npx openspec validate add-k8s-deployment --strict` 通过。

## 6. 收尾

- [x] 6.1 核对禁改清单：services/ 各服务行为代码零改动（seat-ledger 仅新增构建文件）、web/、shared/、根 package.json 与根 package-lock.json、openspec 其他 change、.superpowers/、pocs/ 未被触碰。预期 `git status` 只出现本 change 新增文件。
- [x] 6.2 写 `openspec/changes/add-k8s-deployment/verification-report.md`：实测/未实测分册、命令与输出摘要、占位符清单、遗留项。预期与 spec 的「验证状态如实标注」Requirement 对得上。
