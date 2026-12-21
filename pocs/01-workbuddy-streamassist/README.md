# POC 01：WorkBuddy × streamAssist 代理网关

## 结论

已验证。本地 OpenAI 兼容网关（FastAPI + Uvicorn）把 Gemini Enterprise 的 Discovery Engine `streamAssist` API 接入 WorkBuddy，单坐席实弹走通：ADC 认证、Engine 连通、25 个 WorkBuddy 工具调用、New API Custom 渠道按次计费。

## 验证的额度

GE Assistant 查询按次额度。清单与未证实点见 `./docs/ge-quota-mechanism.md`（仓库根路径）。

## 环境

| 项 | 要求 |
|---|---|
| 系统 | macOS / Linux |
| Python | 3.10+ |
| gcloud | 已安装且完成 ADC 登录（见 `./docs/auth-and-billing.md`） |
| 权限 | 账号在目标 GCP 项目有 Discovery Engine 调用权限（如 `roles/discoveryengine.user`）与 Gemini Enterprise 许可 |
| 网络 | 可访问 `discoveryengine.googleapis.com` |

## 步骤

1. ADC 登录与参数确认：见仓库根 `docs/auth-and-billing.md`。
2. 获取原仓库并一键部署：

```bash
git clone https://github.com/zhengmike/workbuddy-gemini-enterprise-skill.git
cd workbuddy-gemini-enterprise-skill
bash scripts/install.sh --project <GCP_PROJECT_ID> --location global --app-id <GE_APP_ID>
```

预期结果：网关部署到 `~/.local/share/ge-streamassist/`，LaunchAgent（macOS）或 systemd --user（Linux）注册成功，`~/.workbuddy/models.json` 安全合并并自动备份。

3. 重启 WorkBuddy，模型列表选择 Gemini Enterprise 自定义模型（`ge-streamassist`、`ge-neon`、`ge-carbon`、`ge-hydrogen`）。
4. 工具桥验证：在 WorkBuddy 里下发一个需要读写本地文件的任务。
   预期结果：模型发起工具调用，WorkBuddy 本地执行并回传结果，多轮对话连续。
5. 计费验证：网关接口注册为 New API Custom 渠道，发起对话后在 New API 渠道日志核对按次计数。
   预期结果：每次对话在渠道日志留下一条计数记录。

## 结果与遗留

已验证：

- ADC 认证与 Engine 连通。
- 25 个 WorkBuddy 工具的双向桥接（本地读写文件、终端命令）。
- 思考过程折叠：`streamAssist` 的 `thought: true` 分片映射为 `delta.reasoning_content`。
- 多轮会话池：消息前缀 Hash 复用 Discovery Engine Session。
- 图片上下文：Base64 图片经 `addContextFile` 上传并引用。
- New API Custom 渠道按次计费。

遗留（后续 POC 方向）：

- 19 条 Assistant 查询与请求的逐条对应未建立（计量粒度问题）。
- 从零完整安装流程未做第二遍复验。
- 多坐席池化未验证。
- New API 侧条款位置登记未完成。

## 资产与指针

- 脚本：本目录 `scripts/`，迁自原仓库 commit 4886c6d。
  - `streamassist_proxy.py`：OpenAI ↔ Discovery Engine `streamAssist` 适配网关。
  - `configure_models.py`：安全合并 `~/.workbuddy/models.json`（含自动备份）。
  - `install.sh`：一键部署、常驻服务注册与健康检查。
  - `requirements.txt`：Python 依赖。
- 原仓库：`github.com/zhengmike/workbuddy-gemini-enterprise-skill`（本地 origin 为 fork Bright-Liu/workbuddy-gemini-enterprise-skill）。
- fork 演进：`4886c6d` 之后追加安全加固提交 `db78ba0`（2026-12-21），修复本 POC 记录的 V1/V2/V5/V6 四项缺陷，回归套件见 fork `tests/test_hardening.py`（15 项断言）。同日追加 `6ba5085`：assistant-adapter 默认迁移 Discovery Engine v1（带 tools 的请求保留 v1alpha 的 `actionSpec.actionDisabled`），移除 v1 拒绝的 `assistSkippingMode`，修复 `fileIds` 注入缺陷 V7（该字段在两版本 schema 均不存在），并补通道限速熔断（429 窗口冷却、TOS 措辞 403 冻结，回归套件 fork `tests/test_v1_migration.py` 28 项断言）。本目录 `scripts/` 快照仍为 `4886c6d` 基线，生产化以后续 fork 提交为准。
- 知识库验证档（执行细节与证据链）：`./02_wiki/06_projects/202612_reverse_antigravity/05_testing/workbuddy_ge_skill_local_verification.md`
- 知识库计费认知篇：`./02_wiki/06_projects/202612_reverse_antigravity/01_requirements_and_goals/google_ai_product_landscape_and_billing.md`
