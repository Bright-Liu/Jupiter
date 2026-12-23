# k8s-deployment Specification

## Purpose

为九江内网 k8s（linux/amd64）提供 Jupiter 坐席池化平台五个组件（seat-router、seat-ledger、seat-agent、agy-shell、web-console）的可复现镜像构建与部署交付物：交叉构建发布脚本、Deployment/Service/ConfigMap/Secret 模板、凭证占位注入方案与部署顺序文档，且未验证项不得冒充已验证。

## ADDED Requirements

### Requirement: 交叉构建发布脚本

系统 SHALL 提供一个发布脚本，从仓库根为五个组件构建 linux/amd64 镜像。镜像 tag MUST 为 `<registry>/<project>/<service>:<git-sha>`，其中 registry 与 project 来自环境变量；脚本 MUST 拒绝在 registry 或 project 缺失时执行，且 MUST NOT 产生 latest 标签。构建上下文 MUST 是仓库根（各服务 Dockerfile 依赖 `file:` 相对路径的 shared 包）。

#### Scenario: 正常构建 seat-ledger

- **WHEN** 在设置 `JUPITER_REGISTRY` 与 `JUPITER_PROJECT` 后执行 `deploy/scripts/buildx-push.sh seat-ledger`
- **THEN** 脚本以仓库根为上下文调用 `docker buildx build --platform linux/amd64`，产物 tag 为 `<registry>/<project>/seat-ledger:<git-sha>`，退出码 0

#### Scenario: 缺少必填环境变量

- **WHEN** 未设置 `JUPITER_REGISTRY` 或 `JUPITER_PROJECT` 就执行脚本
- **THEN** 脚本打印缺失变量名并以非零退出码结束，不调用 docker

#### Scenario: 不支持的服务名与 latest 标签

- **WHEN** 以不在支持清单内的服务名调用脚本，或尝试通过任何参数让脚本产出 latest 标签
- **THEN** 脚本拒绝执行并以非零退出码结束

### Requirement: seat-ledger 生产镜像

seat-ledger SHALL 拥有多阶段 Dockerfile，产出以非 root 用户运行的生产镜像。镜像 MUST 携带编译产物、migrations 目录与生产依赖，MUST 包含一个从进程环境加载配置并启动服务的入口（`loadConfig` + `startLedgerServer`），MUST NOT 包含开发依赖与任何源码外的机密。服务启动 MUST 自动执行台账迁移（沿用 `startLedgerServer` 现有行为）。

#### Scenario: 镜像构建成功

- **WHEN** 在仓库根执行 seat-ledger 镜像构建
- **THEN** 构建成功，运行层不含 typescript、vitest 等开发依赖

#### Scenario: 容器探活冒烟

- **WHEN** 以合法的 `DATABASE_URL` 与 `ADMIN_TOKENS` 环境变量启动容器，并从容器内探测 `/health/live`
- **THEN** 探测返回 200；健康检查指令使用 `/health/ready`，数据库不可用时该端点返回 503

#### Scenario: 配置缺失快速失败

- **WHEN** 不带任何环境变量启动容器
- **THEN** 进程以非零退出码退出，错误信息只含缺失变量名，不含任何变量值

### Requirement: k8s 部署模板

仓库 SHALL 在 `deploy/k8s/` 提供 seat-router、seat-ledger、seat-agent、web-console 的 Deployment 与 Service 模板，及各自的 ConfigMap；seat-agent 模板 MUST 通过 initContainer 以 agy-shell 镜像向 Pod 内灌入 agy-shell 运行树。探针 MUST 对齐各服务真实健康端点（seat-router 与 seat-ledger 用 `/health/live` 与 `/health/ready`，seat-agent 用 `/healthz`，web-console 用 TCP 探测 nginx 端口）。副本与资源初值 MUST 按保守值给出并标注待压测校准（seat-router 2 副本、seat-ledger 1 副本起步、seat-agent 按池节点部署）。模板 MUST 另含 seat-router 数据库迁移的一次性 Job 与可选的 in-cluster PostgreSQL/Redis 模板，后者 MUST 标注「仅试点」。

#### Scenario: 探针端点与代码一致

- **WHEN** 核对模板中的 liveness/readiness 探针路径与各服务源码健康路由
- **THEN** 每个探针路径都能在对应服务源码中找到对应的 GET 路由，不存在虚构端点

#### Scenario: agy-shell 运行树灌入

- **WHEN** seat-agent Pod 启动
- **THEN** initContainer 先把 agy-shell 镜像内的运行树复制到 Pod 内共享目录，seat-agent 容器随后挂载该目录，使 `AGY_AGENT_SHELL_ENTRY` 缺省解析落在挂载点

#### Scenario: in-cluster 数据库仅试点

- **WHEN** 阅读可选 in-cluster PostgreSQL/Redis 模板
- **THEN** 文件内注释与 README 都标明「仅试点」，且 README 说明生产优先使用九江现场提供的 PG/Redis

### Requirement: 凭证占位注入

所有 Secret 模板 SHALL 只含占位符。GE/ADC 凭证 MUST 采用 Secret 静态文件挂载（`GOOGLE_APPLICATION_CREDENTIALS` 指向挂载文件路径），令牌类变量（数据库连接串、ADMIN/OPS 令牌、服务令牌）MUST 经 Secret 注入环境变量。仓库 MUST NOT 提交任何真实凭证、令牌或内网地址。

#### Scenario: Secret 模板全占位

- **WHEN** 检查 `deploy/k8s/` 全部 Secret 模板
- **THEN** 每个值都是占位符或空骨架，注释说明九江现场需要替换的字段

#### Scenario: ADC 凭证文件挂载

- **WHEN** seat-agent Pod 声明 GE 凭证
- **THEN** Secret 以只读文件方式挂载到固定路径，环境变量 `GOOGLE_APPLICATION_CREDENTIALS` 指向该路径下的占位文件名，不把凭证内容写进环境变量值

### Requirement: 部署顺序与字段替换文档

`deploy/k8s/README.md` SHALL 说明部署顺序（命名空间与 Secret → 数据库可达性确认 → 迁移 Job → 各 Deployment → 冒烟探活）与逐文件字段替换清单。每个需要九江现场填写的占位符 MUST 在清单中出现，并注明取值来源（现场提供、密钥管理或由脚本生成）。

#### Scenario: 占位符可对照替换

- **WHEN** 按 README 清单逐项检查模板文件
- **THEN** 模板中每个 `<...>` 占位符都能在清单中找到对应的文件、字段与填写说明

### Requirement: 验证状态如实标注

部署交付物 SHALL 区分已实测项与未实测项。未经端到端实测的方案（seat-agent 的 agy-shell 运行树共享卷灌入、真实 agy 二进制链路、E1 外部验收清单）MUST 在 README 与验证报告中标注「未经端到端实测」，不得标为已验证。

#### Scenario: 状态声明不越界

- **WHEN** 阅读 README 与验证报告
- **THEN** 每条已实测结论都可对应到一次本机执行记录，未执行项列在「未实测」清单且注明归属（E1/E2 或后续轮次）
