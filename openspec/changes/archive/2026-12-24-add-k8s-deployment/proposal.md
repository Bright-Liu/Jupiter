# add-k8s-deployment

## Why

九江试点要上一台内网 k8s（linux/amd64）跑 Jupiter 坐席池化平台，目前仓库没有面向 k8s 的部署交付物：seat-ledger 连生产镜像都构建不出来（只有本地 compose），五个组件没有一个 Deployment/Service/ConfigMap/Secret 模板，本机 arm64 也还没有一套固定的交叉构建与发布流程。没有这批交付物，平台无法在九江现场落第 E1 之外的任何真机验证。

## What Changes

- 新增 `services/seat-ledger/Dockerfile`（多阶段、非 root、携带启动垫片与 migrations），补齐该服务缺失的生产镜像构建能力；不改该服务任何行为代码、不新增 npm 依赖。
- 新增 `deploy/docker/web-console.Dockerfile`：把 web/console 的 vite 静态产物打进 nginx 托管镜像（走根 workspaces 与根锁文件，构建期注入 `VITE_API_MODE=live`）。
- 新增 `deploy/k8s/` 模板：seat-router、seat-ledger、seat-agent（含 agy-shell 运行树 initContainer 灌入）、web-console 四个组件的 Deployment + Service + ConfigMap + Secret 占位骨架，外加 seat-router 迁移 Job、可选 in-cluster PostgreSQL/Redis 模板（标注「仅试点」）与 README（字段替换清单 + 部署顺序）。
- agy-shell 不出独立可服务 Deployment：其监听地址硬编码 127.0.0.1（`services/agy-shell/src/server.ts`），对外不可达；模板中以 initContainer 引用其镜像为 seat-agent Pod 灌运行树，另附单机排障用附录清单（在 README 内说明，不提供独立 yaml）。
- 新增 `deploy/scripts/buildx-push.sh`：从仓库根构建五个镜像，`--platform linux/amd64`，tag 固定为 `<registry>/<project>/<service>:<git-sha>`，registry 与项目名走环境变量，禁用 latest 标签。
- 全部模板使用占位符；凭证一律走 k8s Secret（ADC 凭证文件挂载 + 令牌类 secretKeyRef），不提交任何真实凭证、令牌、内网地址。
- 新增 OpenSpec capability `k8s-deployment` 的 spec。

不在本 change 内：

- New API 的部署与运维（约束 C8：本项目只注册渠道，不部署 New API）。
- assistant-adapter 的镜像与模板（其 Dockerfile 由 add-assistant-adapter 通道管理，本 change 只留 README 待办注记）。
- HPA、Ingress、TLS 证书、监控栈（Prometheus/Grafana）等集群级组件。
- seat-agent 镜像内置 agy-shell 运行树（runbook §9 建议的更稳落法，需改 seat-agent Dockerfile，归 E1 轮）。
- 真实 agy 二进制的下载、收据生成与身份启动链路联调（E1 外部验收，见 runbook §8）。

## Capabilities

### New Capabilities

- `k8s-deployment`: 五组件镜像交叉构建、k8s 部署模板、凭证占位注入、部署顺序文档与验证状态如实标注。

### Modified Capabilities

无。

## Impact

- 新增目录 `services/seat-ledger/`（仅构建文件：Dockerfile、Dockerfile.dockerignore、docker/start.mjs）、`deploy/`（docker、k8s、scripts）；不改 services/ 各服务行为代码，不动 web/、shared/、根 package.json 与根 package-lock.json。
- seat-ledger 镜像构建上下文为仓库根（`@jupiter/contracts` 与 `@jupiter/ledger-client` 是 `file:` 相对依赖），与 seat-router/seat-agent/agy-shell 现有 Dockerfile 同构。
- 交付物状态分级：已实测项与未实测项在 README 与 verification-report 中分开登记；seat-agent 的 agy-shell 运行树共享卷方案沿 runbook §0 声明为「未经端到端实测」。
- 依赖约束 C3（出网只经官方二进制或官方接口）：基础镜像取 Docker Hub 官方镜像（node、nginx、postgres、redis），构建不接入任何第三方镜像源。
