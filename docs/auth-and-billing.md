# 认证与计费对接操作

两条通道的认证前置与计费对接步骤。机制分析在知识库，本文是操作口径。

## POC 01：GE streamAssist（ADC 认证）

### 前置环境

1. 安装 gcloud CLI（macOS：`brew install --cask google-cloud-sdk`）。
2. Python 3.10+。

### ADC 登录

```bash
gcloud auth application-default login
```

预期结果：弹出浏览器授权，终端显示凭据已写入 `~/.config/gcloud/application_default_credentials.json`。

```bash
gcloud auth application-default set-quota-project <GCP_PROJECT_ID>
```

预期结果：提示 quota project 设置成功。

### 三个参数

| 参数 | 说明 |
|---|---|
| `GCP_PROJECT_ID` | GCP 项目 ID |
| `GE_LOCATION` | `global` / `us` / `eu`，默认 `global` |
| `GE_APP_ID` | Gemini Enterprise Engine App ID |

### 计费对接（New API Custom 渠道）

已验证路径：网关暴露 OpenAI 兼容接口，注册为 New API 的 Custom 渠道后按次计费走通。模型名用 `ge-streamassist`、`ge-neon`、`ge-carbon`、`ge-hydrogen` 等自定义名。

## POC 02：agy CLI（订阅登录）

1. 安装 Antigravity.app，自带 `agy`（常见路径 `~/.gemini/bin/agy`，注意该路径不在 dsh-agy-native 插件自动发现清单内）。
2. 登录订阅账号：

```bash
agy login
```

预期结果：浏览器授权完成，`agy` 处于已登录状态。

3. 零 Token 诊断（不消耗额度）：

```bash
npx dsh-agy-native doctor
```

预期结果：输出订阅档位与模型路由清单。实测输出 Gemini Enterprise Plus 档位、11 条模型路由（28 个原始变体）。

## 环境红线

- 运行环境剥离 `GEMINI_API_KEY` / `GOOGLE_API_KEY` 环境变量，防止误扣按量计费额度（dsh-agy-native 插件已内置该行为，自建通道需自查）。
- 代理配置：`streamAssist` 网关侧在 `~/.local/share/ge-streamassist/.env` 配 `HTTPS_PROXY`。
