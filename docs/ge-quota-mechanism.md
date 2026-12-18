# GE 账号关联额度：已验证清单与探测口径

本文只维护操作口径：有哪些额度、验证到什么程度、怎么探测。计量机制与证据链的正文在知识库分析篇：

`./02_wiki/06_projects/202612_reverse_antigravity/01_requirements_and_goals/google_ai_product_landscape_and_billing.md`

## 已验证额度清单

| 额度 | 通道 | 计量口径 | 验证状态 |
|---|---|---|---|
| GE Assistant 查询 | Discovery Engine `streamAssist`（ADC 认证） | 按次计；160/200 次档位来自官方文档口径，单请求计量粒度未证实 | POC 01 实测走通，逐条对应未建立 |
| Antigravity AI Developer tools | 官方 `agy` CLI ACP 通道 | 订阅档位共享周池（7 天） | POC 02 实测走通（53 项断言 + 78 次 MCP 工具调用） |
| 订阅档位识别 | `dsh-agy-native doctor` 零 Token 诊断 | 输出订阅档位与模型路由，不消耗额度 | POC 02 实测（Gemini Enterprise Plus 档位，11 条路由 28 变体） |

## 官方文档证实的功能额度（未实测，2026-12-18 核验）

GE web app 另有三项独立每日功能配额，与上表两本账分开跟踪，超额统一按 Agent Platform 价格 PAYG：

| 功能 | 底层模型服务 | Standard 每许可每天 | Plus 每许可每天 |
|---|---|---|---|
| 图片生成 | Gemini Nano Banana 3（2026-12-14 GA；Standard/Plus 默认关、Business 默认、仅 Global 区域） | 5 张 | 10 张 |
| 视频生成 | Gemini Omni 1.2 Flash（2026-11-06 GA，global 区域替代 Veo 3.1；需管理员开启） | 2 次请求 | 3 次请求 |
| Deep Research | Made by Google 代理（研究计划工作流，非裸模型） | 3 次 | 10 条 |

池化与单用户乘数规则同 Assistant 查询。模型演进链与证据边界见知识库计费认知篇 4.2（锚点见文首）。

## 未证实点（后续 POC 方向）

- Assistant 查询单请求计量粒度：查询与请求的逐条对应关系尚未建立。
- 单用户限制开关的实际生效方式（关闭时无限制；开启后乘数默认 10 的官方口径未实测）。
- AI Developer tools 周池的重置时点与跨项目共享边界。
- 图片/视频/Deep Research 三项功能额度的逆向入口与计量方式：已验证的 `streamAssist` 与 `agy` ACP 通道均不触达；待抓 GE web app 生成请求确认端点归属。
- Deep Research 底层模型：配额页、release notes、research-assistant 文档三处均未点名（Antigravity `toolsSpec` 中的图像与视频生成工具项是另一条待验证线索）。

## 已知红线

- 直连 `cloudcode-pa.googleapis.com` 私自发包会撞指纹扫描：先收到无 `Retry-After` 的假 429，重试升级为 403 TOS_VIOLATION 封禁。
- POC 一律走官方通道：GE 侧用 `streamAssist` API（ADC），Antigravity 侧用 `agy acp --stdio`。
