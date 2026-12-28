# Jupiter

坐席池化平台仓库：把 Google AI 账号的模型服务额度通道生产化为可部署服务。本仓库由额度逆向 POC 试验场演进而来，POC 证据保留在 `pocs/`。

术语说明：

- **GE**（Gemini Enterprise）：Google Cloud 的企业 AI 坐席平台，模型入口是 Discovery Engine 的 `streamAssist` API。
- **Antigravity / `agy`**：Google 的 AI 编码产品线；本机官方 CLI 叫 `agy`，背后走 Google AI Pro/Ultra 订阅额度。
- **额度**：上述账号体系里可消耗的模型调用量，例如 GE Assistant 查询按次额度、Antigravity AI Developer tools 周池。

每个 POC 目录自包含：验证过程总结、可复现脚本、脱敏证据。新增 POC 直接加编号目录。

## POC 索引

| 编号 | 名称 | 验证的额度通道 | 状态 |
|---|---|---|---|
| 01 | [workbuddy-streamassist](./pocs/01-workbuddy-streamassist/README.md) | GE Discovery Engine `streamAssist`（Assistant 查询按次额度），含 New API 按次计费对接 | 已验证 |
| 02 | [dsh-agy-native](./pocs/02-dsh-agy-native/README.md) | Antigravity `agy` CLI ACP 通道（AI Developer tools 订阅周池额度） | 已验证 |
| 03 | [agy-shell](./pocs/03-agy-shell/README.md) | Antigravity `agy` 通道二协议执行层（OpenAI 服务壳，假上游离线验证，未实弹） | 部分验证 |

## 目录结构

```text
Jupiter/
├── README.md
├── AGENTS.local.md        # 本地文件，不入库：知识库锚点 → 本机绝对路径映射
├── package.json           # npm workspaces 根：只纳入 shared/* 与 web/*
├── biome.json             # Biome lint 配置（门禁机制见「验证」小节）
├── pocs/                  # POC 证据：验证过程总结、可复现脚本、脱敏证据
│   ├── 01-workbuddy-streamassist/   # GE streamAssist 代理网关 POC
│   ├── 02-dsh-agy-native/           # Antigravity ACP 通道 POC
│   └── 03-agy-shell/                # agy-shell 协议执行层 POC（已迁入 services/）
├── services/              # 可部署服务，不进根 workspaces，各自独立安装
│   ├── agy-shell/           # agy ACP 上游的 OpenAI 兼容协议执行层（POC 03 迁入）
│   ├── seat-agent/          # 坐席身份目录分配，为每个身份拉起独立 agy-shell 进程
│   ├── seat-router/         # 接入网关：APIKey 鉴权、模型授权、来源网段限制、RPM 与并发限流
│   ├── seat-ledger/         # 坐席台账：上游尝试事件落库 PostgreSQL，提供用量与对账查询 API
│   └── assistant-adapter/   # GE 通道适配：把 GE streamAssist 端点转换为 OpenAI 兼容接口
├── shared/                # 跨服务共享包（根 workspaces，经 dist/ 消费）
│   ├── contracts/           # 跨服务契约单一来源：错误码、台账事件、关联 ID、指标命名
│   ├── admission/           # 准入控制共享包：鉴权、限额、来源 IP 校验、模型匹配
│   └── ledger-client/       # 坐席台账写入 SDK
├── web/
│   └── console/           # 管理控制台前端
├── deploy/                # 部署物
│   ├── k8s/                 # 九江内网 k8s 部署清单（占位符模板）
│   ├── scripts/             # buildx 镜像交叉构建与发布脚本
│   └── docker/              # web-console 与 state-sync 的 Dockerfile
├── openspec/              # 规格驱动变更：change 提案、任务与主 spec
├── scripts/
│   └── verify-all.sh      # 全仓验证唯一入口
├── lint/                  # lint 基线快照与说明
└── docs/                  # 公共口径文档与 superpowers 历史实施计划
```

## 验证

在仓库根执行：

```sh
npm ci
bash scripts/verify-all.sh
npx openspec validate <change-name> --strict
```

- `npm ci`：按根 lockfile 安装 shared/* 与 web/* workspaces 依赖。
- `bash scripts/verify-all.sh`：全仓验证唯一入口，依次执行依赖安装、三个 shared 包构建、九个包 typecheck 与 test、lockfile 漏洞审计。
- `npx openspec validate <change-name> --strict`：strict 模式校验 OpenSpec change，`<change-name>` 换成具体 change 名，例如 `npx openspec validate harden-delivery-baseline --strict`。

## 与知识库的分工

- 本仓库放「可复现的试验」：步骤、命令、脚本、脱敏证据。
- Virgo 知识库放「分析结论」：机制逆向、源码解析、证据链推理。
- 两边都涉及的主题，正文只在知识库，本仓库放锚点指针。

知识库对应系列：`./02_wiki/06_projects/202612_reverse_antigravity/`。

新增 POC 时，README 骨架参照知识库模板（权威版本）：`./00_schema/templates/01_sdlc/jupiter-poc/poc-readme.template.md`。

## 链接约定

文档中 `./02_wiki/...` 形式的链接是本机知识库锚点，不是本仓库内路径，在 GitHub 上不可解析，这是预期行为。

映射规则记录在 `AGENTS.local.md`（本地文件，不入库；Claude Code 侧镜像为 `CLAUDE.local.md`）。仓库内任何文件不出现本机用户目录。

## 凭据红线

- 凭据（ADC 凭据、OAuth token、API key）一律不入库，私有仓库同样执行。
- 原始请求/响应日志不入库；`evidence/` 目录只收脱敏摘要。
