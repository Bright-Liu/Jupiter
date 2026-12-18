# GE 账号关联额度：已验证清单与探测口径

本文只维护操作口径：有哪些额度、验证到什么程度、怎么探测。计量机制与证据链的正文在知识库分析篇：

`./02_wiki/06_projects/202612_reverse_antigravity/01_requirements_and_goals/google_ai_product_landscape_and_billing.md`

## 已验证额度清单

| 额度 | 通道 | 计量口径 | 验证状态 |
|---|---|---|---|
| GE Assistant 查询 | Discovery Engine `streamAssist`（ADC 认证） | 按次计；160/200 次档位来自官方文档口径，单请求计量粒度未证实 | POC 01 实测走通，逐条对应未建立 |
| Antigravity AI Developer tools | 官方 `agy` CLI ACP 通道 | 订阅档位共享周池（7 天） | POC 02 实测走通（53 项断言 + 78 次 MCP 工具调用） |
| 订阅档位识别 | `dsh-agy-native doctor` 零 Token 诊断 | 输出订阅档位与模型路由，不消耗额度 | POC 02 实测（Gemini Enterprise Plus 档位，11 条路由 28 变体） |

## 未证实点（后续 POC 方向）

- Assistant 查询单请求计量粒度：查询与请求的逐条对应关系尚未建立。
- 单用户限制开关的实际生效方式（关闭时无限制；开启后乘数默认 10 的官方口径未实测）。
- AI Developer tools 周池的重置时点与跨项目共享边界。

## 已知红线

- 直连 `cloudcode-pa.googleapis.com` 私自发包会撞指纹扫描：先收到无 `Retry-After` 的假 429，重试升级为 403 TOS_VIOLATION 封禁。
- POC 一律走官方通道：GE 侧用 `streamAssist` API（ADC），Antigravity 侧用 `agy acp --stdio`。
