# Jupiter

逆向 Google AI 账号模型服务额度的 POC 试验场。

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

## 目录结构

```text
Jupiter/
├── README.md
├── AGENTS.local.md      # 本地文件，不入库：知识库锚点 → 本机绝对路径映射
├── .gitignore
├── docs/                # 跨 POC 公共操作口径（机制分析正文在知识库）
│   ├── ge-quota-mechanism.md    # 已验证额度清单与探测口径
│   ├── auth-and-billing.md      # ADC / agy 认证与 New API 计费对接操作
│   └── verification-method.md   # 额度消耗验证方法论
├── pocs/
│   ├── 01-workbuddy-streamassist/   # GE streamAssist 代理网关 POC
│   └── 02-dsh-agy-native/           # Antigravity ACP 通道 POC
└── shared/              # ≥2 个 POC 复用的资产再提炼进来（暂空）
```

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
