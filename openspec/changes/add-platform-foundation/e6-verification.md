# E6 真实 New API 外部验收记录（实施计划 Task 11）

- 状态：**阻塞：缺少测试 New API 或管理员配合**（2026-12-23 登记）。
- 按实施计划 Task 11 Step 5 要求：现场环境缺失时不执行联调、不构造 mock 或本地假 New API 冒充现场验收，tasks 第 8 组（8.1–8.4）保持未勾选。

## 阻塞原因

本开发机无已部署的测试 New API 实例，也无配合验收的管理员现场。E6 的四个验收点（渠道连通、错误码/Retry-After/key 轮换区分、`upstream_request_id` 关联、双实例隔离）必须在真实 New API 行为下观察，本地无法等价替代。

## 现场就绪后待执行的验收步骤（对应 tasks 8.1–8.4 与计划 Step 1–4）

1. **配置测试渠道**（tasks 8.1）：在测试 New API 创建独立渠道，填入 caller APIKey 与上游地址（seat-router 准入后推理路由返回 501 `model_dispatch_not_implemented`，这是预期结果，不得记为模型调用成功）。记录 New API 版本、渠道类型、模型清单与操作时间，不记录完整 key。
2. **验证准入行为**（tasks 8.2）：成功鉴权、未授权模型 403、RPM/并发 429（带 Retry-After）、停用 caller 403、key 双活轮换（新 key 立即可用、旧 key 吊销即时 401）。
3. **验证请求关联**（tasks 8.3）：检查 New API 日志的 `upstream_request_id` 是否等于本项目 `correlation_id`（响应头 `X-Request-Id`）；若现场版本不捕获，改验 `X-Request-Id` 透传并记录版本差异。
4. **接入第二个实例**（tasks 8.4）：不同 caller 重复关键用例，确认 key、限额、审计、指标和停用互不影响。

## 已就绪的本地前置（供现场参考）

- 服务镜像 `seat-router:test`（Task 10 构建，Node 22 非 root，多副本演练 5/5 通过，见同目录 `verification-report.md`）。
- 管理 API 与审计查询可用（Task 4），caller 与 APIKey 生命周期用例见 `services/seat-router/README.md`。
- 错误码表见 `services/seat-router/README.md` 与 `src/errors.ts` 注册表；限流响应头语义见 `specs/caller-access/spec.md`。

## 验收后动作

四步全部通过后勾选 tasks 8.1–8.4，把结果（New API 版本、渠道配置摘要、每步预期/实际/结论）回填本文件，再走 /opsx:verify 与归档。
