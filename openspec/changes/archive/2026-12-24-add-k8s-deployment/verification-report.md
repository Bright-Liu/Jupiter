# add-k8s-deployment 验证报告

验证时间：2026-12-23。验证人：add-k8s-deployment 会话（worktree
`.worktrees/add-k8s-deployment`，分支 `add-k8s-deployment`，BASE `eb09ac2`）。

对照规格：`openspec/changes/add-k8s-deployment/specs/k8s-deployment/spec.md`
六条 Requirement。对应任务清单 `tasks.md`，勾选状态见该文件。

## 一、实测通过

### 1. 模板静态校验（tasks 5.1）

- `yamllint -d relaxed deploy/k8s/*.yaml`：退出码 0，零告警（两处初检超长行
  已拆行复检归零）。
- kubectl client dry-run：本机 kubectl 可用但无集群，`kubectl apply
  --dry-run=client` 在新版 kubectl 需要连 API discovery（报 `unable to
  recognize ... dial tcp [::1]:8080`），离线不可执行。按任务原文 fallback
  执行 yamllint + 结构核对，并在 README 登记「现场 apply 前先跑
  `kubectl apply --dry-run=server`」。
- 结构核对（ruby YAML 解析，脚本存 /tmp 不入库）：六个文件逐文档校验
  apiVersion/kind/metadata.name/metadata.namespace 在位；Deployment/Job/
  StatefulSet 的 pod template 内每个容器有 image 与 resources，业务容器有
  livenessProbe；Service 有 ports 与 selector。首跑两个报错均为校验器自身
  过严（Namespace 无 namespace 字段属正常、Job 容器不要求探针），修正后
  通过。输出：`structural check OK`。
- 探针路径对读源码：router/ledger 用 `/health/live`、`/health/ready`
  （seat-router `src/health/routes.ts:56,58`；seat-ledger
  `src/routes/health.ts:30,32`），agent 用 `/healthz`（`src/server.ts`），
  console 用 `/`（nginx 静态站），与模板逐条一致。

### 2. seat-ledger 镜像构建与冒烟（tasks 5.2）

- 构建过程如实记录：第一次构建失败于 runtime-deps 阶段——RUN 内相对路径
  `cd ../shared/ledger-client` 写错（从 `/build/shared/contracts` 出发应为
  `/build/shared/ledger-client`），已修正为绝对路径 cd 后重建成功（提交
  「fix: seat-ledger runtime-deps 阶段 cd 改绝对路径」）。
- 构建：`docker buildx build --platform linux/amd64 --load -f
  services/seat-ledger/Dockerfile -t seat-ledger:smoke-<sha> .`（仓库根
  上下文）退出码 0；`docker image inspect` 确认 `linux/amd64`（arm64 宿主机
  经 Rosetta 模拟运行，docker run 有平台不匹配 WARNING 属预期）。
- fail-fast 冒烟：`DATABASE_URL` 指向不可达地址，容器退出码 1，日志为
  pg 连接错误 `Error: Connection terminated unexpectedly`（启动自动迁移建连
  即失败、进程退出），符合「外部 PG 不可达时 fail-fast」。
- 探活冒烟：以 compose PG（`services/seat-ledger/compose.yaml`，宿主 5433）
  为依赖起容器，`GET /health/live` → `200`；`GET /health/ready` →
  `{"status":"ok"}` 200（SELECT 1 通过、无迁移 pending，启动自动迁移已在
  冒烟库执行）。冒烟容器与 compose 依赖已清理。

### 3. 脚本负路径（tasks 5.3）

`deploy/scripts/buildx-push.sh` 三类拒绝路径全部非零退出：

| 负路径 | 命令要点 | 实测退出码 |
| :--- | :--- | :--- |
| 缺必填环境变量 | 不设 `JUPITER_REGISTRY`/`JUPITER_PROJECT` 调 seat-router | 1 |
| 未知服务名 | `unknown-svc` | 1 |
| latest 注入尝试 | 服务名传 `seat-router:latest`（脚本白名单不匹配即拒） | 1 |
| 附加：多余参数 | 两个位置参数 | 2 |

`bash -n` 通过；`shellcheck -S error deploy/scripts/buildx-push.sh` 零问题。
tag 恒为 `<REGISTRY>/<PROJECT>/<service>:<git 短 sha>`，脚本内无 latest 字样
分支。

### 4. OpenSpec 校验（tasks 5.4）

`npx openspec validate add-k8s-deployment --strict` 输出
`Change 'add-k8s-deployment' is valid`。

### 5. 禁改清单核对（tasks 6.1）

`git status` 干净；`git diff --stat eb09ac2..HEAD` 共 19 个文件、全部为新增、
全部落在允许路径：`deploy/`、`docs/superpowers/plans/`、
`openspec/changes/add-k8s-deployment/`、`services/seat-ledger/` 构建文件。
services/ 各服务行为代码、web/、shared/、根 package.json 与 package-lock.json、
openspec 其他 change、.superpowers/、pocs/、其他 worktree 均未触碰。

## 二、未实测（如实登记）

| 项 | 状态 | 补做条件 |
| :--- | :--- | :--- |
| k8s 模板真实集群 apply | 未执行 | 九江现场；先 `kubectl apply --dry-run=server` |
| seat-agent initContainer+emptyDir 灌 agy-shell 运行树 | 未实测 | E1 真机联调；失败回退=运行树打进镜像 |
| seat-router、seat-agent、agy-shell、web-console 四镜像本机构建 | 只过静态校验 | 需要时按同一 buildx 命令补跑（web-console 需根锁文件合并对齐） |
| seat-ledger 多副本并发迁移 | 未验证 | 副本固定 1；扩副本前置=并发迁移验证 |
| 资源 requests/limits 初值 | 保守估计 | 真机压测后校准 |
| agy 授权四键镜像内消费点 | 未核对 | E8 设计核对 |

## 三、占位符清单（九江现场要填的值）

共 25 类（grep `<[A-Z][A-Z_0-9]*>` 全量清点），逐项取值来源见
`deploy/k8s/README.md`「占位符替换清单」表，此处不复抄。要点：

- 全局：`<NAMESPACE>`、`<REGISTRY>`/`<PROJECT>`、`<GIT_SHA>`。
- 数据库：`<DB_USER>`/`<DB_PASSWORD>`/`<PG_HOST>`/`<PG_PORT>`/`<DB_NAME>`、
  `<REDIS_HOST>`/`<REDIS_PORT>`。
- 令牌：`<ADMIN_TOKENS_COMMA_SEPARATED>`、`<OPS_TOKENS_COMMA_SEPARATED>`、
  `<AGENT_SERVICE_TOKEN>`。
- GE/agy：`<ADC_JSON_CONTENT_PLACEHOLDER>`、四个授权键占位、
  `<RECEIPT_FILE_NAME>`、`<POOL_NODE_LABEL_KEY>`/`<POOL_NODE_LABEL_VALUE>`。
- 代理与试点：`<PROXY_CIDRS_E_G_10_42_0_0_16>`、`<POSTGRES_PASSWORD>`、
  `<STORAGE_CLASS_NAME>`。

## 四、遗留项

1. kubectl dry-run 双门只完成 yamllint+结构核对一门（本机无集群），现场补
   server dry-run。
2. 四镜像（router/agent/agy-shell/console）本机构建冒烟未跑，属可选加固。
3. `HUNG_TIMEOUT_MS` 等台账 ConfigMap 初值取服务缺省语义，现场可调。
4. assistant-adapter 部署件不在本 change（独立通道）。
5. HPA/Ingress/TLS/监控栈不在本 change。

## 五、验证结论

六条 Requirement 逐条核对：①交叉构建发布脚本——脚本落地、负路径四连全部
非零、无 latest 分支，实测通过；②seat-ledger 生产镜像——Dockerfile 落地、
linux/amd64 构建成功、fail-fast 与探活冒烟全过，实测通过；③k8s 部署
模板——六文件落地、探针对齐源码、副本与资源标注齐全，静态校验通过、集群
apply 未实测（如实标注）；④凭证占位注入——Secret 全 `stringData` 全占位、
ADC 文件挂载+令牌 secretKeyRef 双通道、仓库零真实凭证，通过；⑤部署顺序与
字段替换文档——README 六步顺序+25 类占位符全覆盖清单，通过；⑥验证状态如实
标注——模板内注释、README、本报告三处一致，通过。

无 Critical/Important 开放项。未实测项全部登记于第二节，无一冒充已验证。
