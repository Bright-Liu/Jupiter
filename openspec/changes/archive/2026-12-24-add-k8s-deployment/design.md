# add-k8s-deployment 设计

## Context

九江试点环境：单台内网 k8s，节点 linux/amd64；构建机是 arm64 macOS，需要 `docker buildx --platform linux/amd64` 交叉构建。镜像仓库地址现场未定，全部走 `JUPITER_REGISTRY`/`JUPITER_PROJECT` 环境变量占位。九江机房没有 GCP metadata server，GE 凭证与 ADC 走 k8s Secret 静态文件挂载（号池设计既定方案）。约束 C8：不部署不运维 New API，只注册渠道；约束 C3：出网只经官方二进制或官方接口（基础镜像一律取官方源）。

现有资产盘点（逐文件核对过源码）：

| 组件 | 镜像构建 | 端口 | 健康端点 | 备注 |
| :--- | :--- | :--- | :--- | :--- |
| seat-router | Dockerfile 已有（node:22-slim 三阶段） | 3000 | `GET /health/live`、`GET /health/ready`（触 PG+Redis） | 迁移是部署步骤（`npm run migrate`），启动不自动跑；镜像含 migrations 与 node-pg-migrate |
| seat-ledger | 无 Dockerfile（缺口） | 3100（PORT） | `GET /health/live`、`GET /health/ready`（SELECT 1 + 迁移 pending） | 启动自动跑迁移；`src/index.ts` 只是 re-export，没有 CLI 入口 |
| seat-agent | Dockerfile 已有（node:22-bookworm-slim 四阶段） | 8790（AGENT_PORT） | `GET /healthz`（探针面，无认证） | 镜像不含 agy-shell 运行树；`AGENT_SERVICE_TOKEN` 未配置时强制 127.0.0.1 监听 |
| agy-shell | Dockerfile 已有 | 8787 | `GET /healthz` | 监听地址硬编码 127.0.0.1（`src/server.ts`），容器外不可达 |
| web/console | 无 Dockerfile | 8080（nginx） | TCP 探测 | vite 静态产物；`VITE_API_MODE`、`VITE_ADMIN_API_BASE` 是构建期变量；根 workspaces 含 `shared/*`、`web/*` |

凭证链路事实：seat-agent 经 `sanitizeShellEnv` 把自身进程环境透传给 agy-shell 子进程，agy-shell 再透传给 agy CLI；`AGY_STATE_DIR` 会被剔除。已知授权键名（runbook §6）：`GEMINI_API_KEY`、`GOOGLE_API_KEY`、`AGY_ADC_AUTH`、`DSH_AGY_LOCAL_KEY`；ADC 标准文件路径环境变量为 `GOOGLE_APPLICATION_CREDENTIALS`。

## Goals / Non-Goals

**Goals**

- seat-ledger 能构建出生产镜像并在容器内探活。
- 五组件各有可 apply 的 k8s 模板与一份可照做的 README。
- 一条命令把五个镜像交叉构建成 linux/amd64 并推/存为 git-sha tag。
- 凭证注入方案落地为 Secret 模板（全占位），不碰任何服务代码。

**Non-Goals**

- 不提供 HPA、Ingress、TLS、监控栈；不部署 New API；不动 assistant-adapter（另通道）。
- 不把 agy-shell 运行树打进 seat-agent 镜像（要改 seat-agent Dockerfile，归 E1 轮）。
- 不执行 E1 外部验收（真实 agy 二进制、身份启动链路）。

## Decisions

### D1. seat-ledger Dockerfile：四阶段 + 启动垫片，不改 src

镜像阶段结构沿用 seat-agent 已实测的同构模式（contracts 构建 → 服务构建 → 生产依赖树 → 非 root 运行层），布局根 `/srv`：

1. `contracts-build`：`shared/contracts` 无锁文件，`npm install` + `npm run build`；
2. `ledger-client-build`：`shared/ledger-client` 有自己的 package-lock.json，`npm ci`（依赖 file:../contracts 的 symlink）+ `npm run build`；
3. `build`：服务 `npm ci`（完整依赖，typescript 是 devDependency，构建层必须含 dev）+ `tsc`；
4. `runtime-deps`：contracts 目录内 `npm install --omit=dev`（供 zod）、ledger-client 目录内 `npm install --omit=dev`（供其 pg）、服务 `npm ci --omit=dev`；
5. `runtime`：复制生产依赖树与 dist，`USER node`。

两个关键点：

- **启动垫片**：`src/index.ts` 不是可执行入口。新增 `services/seat-ledger/docker/start.mjs`（约 5 行：`loadConfig(process.env)` → `startLedgerServer(config)`），属于构建文件而非行为代码，不碰 `src/`、不新增 npm 依赖。
- **依赖解析链**：`npm ci` 对 `file:` 依赖只建 symlink 不装其依赖（seat-agent 实测确认），所以 runtime-deps 阶段在 contracts、ledger-client 各自目录内补装生产依赖；ledger-client 的 pg 即使缺失也能经 `/srv/services/seat-ledger/node_modules/pg` 向上解析，但按 runbook 模式显式装齐，不赌 hoist 行为。

探针：镜像 HEALTHCHECK 用 `/health/ready`（对齐 seat-router 模式）；CMD `node docker/start.mjs`。基础镜像 `node:22-slim`（与 seat-router 一致，满足 engines `>=22.13.0 <23`）。

### D2. seat-agent Pod 内 agy-shell 运行树供给：initContainer + emptyDir

runbook §3 的 compose 共享命名卷有两个问题：卷内容只在空卷首挂载时灌入（升级要手动重建卷）且未经端到端实测。k8s 落法改为 initContainer：

```
initContainer: cp -a /srv/services/agy-shell/. /seed/
  （镜像 agy-shell:<sha>，emptyDir 卷 agy-shell-runtime）
seat-agent 容器挂载同一 emptyDir 到 /srv/services/agy-shell
```

emptyDir 随 Pod 重建，每次滚动升级 initContainer 重新灌入，天然消除 compose 卷升级陷阱。该方案仍未端到端实测（E1 清单第 4 项的 compose 版本未执行，k8s 版本同属未实测），模板与 README 如实标注。身份目录 `/data/identities` 用 hostPath（uid 1000 属主需现场初始化，runbook §4），agy 发布物 `/opt/agy` 只读 hostPath；副本数按池节点数部署，试点初值 1。

### D3. 凭证注入：Secret 文件挂载为主，环境变量占位为辅

本 change 不允许改镜像入口脚本，所以「Secret 全走文件」在无包装进程时落不到环境变量。落法分两类：

- **ADC 凭证文件**：Secret 挂载只读文件到 `/etc/jupiter/ge/`，`GOOGLE_APPLICATION_CREDENTIALS=/etc/jupiter/ge/adc.json`（标准 ADC 环境变量，agy/gemini CLI 原生识别，无需包装）。
- **令牌类**（DATABASE_URL、ADMIN/OPS TOKENS、AGENT_SERVICE_TOKEN、GEMINI_API_KEY 等）：`secretKeyRef` 注入环境变量；其中 agy 授权键名四个是占位，agy CLI 实际消费点在 vendor 代码内，README 标注「接线待现场核对（E8）」。

Secret 模板用 `stringData`（明文占位，集群侧自动 base64），不用 `data`（避免占位符还得手工 base64）。全部模板零真实凭证、零内网地址。

### D4. agy-shell 不出独立 Deployment

127.0.0.1 硬编码监听使独立 Deployment 不可服务（kubelet httpGet/tcpSocket 探针都打 Pod IP，回环绑定直接失败）。模板中 agy-shell 只以镜像形式出现（seat-agent 的 initContainer 引用）；README 说明单机排障时可用 `kubectl exec` + node fetch 探测（runbook §5 形态）。若日后需要独立 agy-shell 服务，前置条件是 `AGY_SHELL_HOST` 可配置化（runbook §9 遗留），归 agy-runtime 通道。

### D5. 迁移策略：router 用一次性 Job，ledger 随启动

- seat-router：启动不自动迁移（源码注释明确），模板提供 `seat-router-migrate` Job（`restartPolicy: Never`），命令 `npm run migrate`，README 部署顺序要求 Job 成功后再上 Deployment。
- seat-ledger：`startLedgerServer` 先迁移后监听（现状行为），不需要 Job；README 注明多副本并发迁移风险，因此副本初值 1，扩副本前置条件是对账确认（幂等 upsert 设计支持多写，但迁移记账表并发写未验证）。

### D6. web-console 镜像：根 workspaces 构建 + nginx 托管

console 依赖 `@jupiter/contracts`，根 package.json workspaces 已含 `shared/*` 与 `web/*`，根锁文件锁定全部 workspace 依赖。镜像构建（context=仓库根，`deploy/docker/web-console.Dockerfile`）：

1. COPY 根 package.json/package-lock.json + 三个 workspace 的 package.json；
2. `npm ci --workspace @jupiter/contracts --workspace @jupiter/console`（安装两 workspace 依赖，不碰仓库文件）；
3. 构建 contracts dist，再 `npm run build -w @jupiter/console`（`tsc --noEmit && vite build`），构建 ARG `VITE_API_MODE=live`；
4. 运行层 `nginxinc/nginx-unprivileged:stable-alpine`（官方 nginx 镜像、非 root、8080 端口），COPY dist + ConfigMap 提供的 nginx.conf：SPA `try_files` 回落 index.html，`/admin/v1/` 反代 `http://seat-router:3000`（同源路径，免 CORS）。

风险登记：根锁文件正被另一会话演进，镜像构建可复现性锚定提交态锁文件；README 注明构建前先合并对齐。

### D7. PG/Redis：默认外部，in-cluster 仅试点

主路径：九江现场提供 PG 16 与 Redis 7（New API 环境本就是 PostgreSQL，本项目按 schema 隔离共存：router `seat_control`、ledger `seat_ledger`）。模板另附 `postgres-redis-incluster.yaml`（StatefulSet + PVC + Secret，标注「仅试点」，单副本，无备份策略），供现场无现成实例时快速试点。

### D8. 验证门与占位符风格

- 模板校验：本机 kubectl 与 yamllint 均可用，双门都跑——`kubectl apply --dry-run=client --validate=false -f <file>` + `yamllint`（宽松规则集，避免风格误报）；验证报告登记所用命令与结果。
- 镜像冒烟：seat-ledger 本机 `docker buildx build --platform linux/amd64 --load` + 容器内 node fetch `/health/live`（arm64 上 amd64 容器经 Rosetta/QEMU 模拟运行）。
- 占位符统一 `<...>` 角括号风格；Secret 用 `stringData`；镜像 tag 占位 `<REGISTRY>/<PROJECT>/<service>:<GIT_SHA>`。

## Risks / Trade-offs

- **initContainer 灌运行树未实测** → 模板与 README 标注；E1 轮在真实环境验证，若失败回退方案是 E1 时把 agy-shell 运行树打进 seat-agent 镜像（runbook §9 建议）。
- **根锁文件漂移影响 console 镜像构建** → 构建锚定合并后的提交态；tasks 里登记为合并门检查项。
- **amd64 模拟冒烟较慢**（Rosetta/QEMU）→ 只对 seat-ledger 做容器冒烟，其余四个镜像只构建不运行。
- **agy 授权键消费点未核对**（vendor 内部）→ 模板给占位与两种注入通道，README 明确「现场接线前需按 E8 设计核对」，不冒充已接通。
- **探针语义**：seat-agent `/healthz` 200 只代表进程在，`healthy:0`（刚启动无身份）属正常，readiness 不据此打 503；README 说明排查手法。

## Open Questions

无。镜像仓库地址、内网域名、凭证取值都是九江现场填空项，已在 README 清单登记，不阻塞本 change。
