# tool-probe 真实探针（烧 Assistant 额度，默认拒绝运行）

直连 GE streamAssist 验证工具模拟协议的提示词命中率。真实请求会消耗 lkaixin875
坐席 Assistant 日池额度，属于 BLOCKED-ON-USER 项：必须先获得用户对探针窗口与
次数上限的明确批准（OpenSpec change `add-adapter-tool-simulation` 任务 0.5）。

## 安全纪律

- 凭据只从环境变量 `GE_BEARER_TOKEN` 读取；脚本不接收、不打印、不落盘令牌。
- 录制产物写入 `records/<日期>/`，该目录被 gitignore 忽略，绝不提交。
- 落盘前经 `src/redact.ts` 的 `redactText` 脱敏（Bearer/APIKey/连接串模式）；
  脱敏后仍需人工 `grep -R -iE "bearer|api[_-]?key|sk-" records/<日期>/` 复核。
- 探针代码只做请求编码、响应分类与记录，不执行任何工具、不注册任何工具。

## 用法

```sh
# 离线校验：检查语料可解析、打印执行计划，不发任何网络请求（无需确认旗标）
npx tsx scripts/tool-probe/run-probe.ts --dry-run

# 真实探针：两个旗标缺一不可，缺参一律拒绝运行
npx tsx scripts/tool-probe/run-probe.ts \
  --confirm-burn-assistant-quota \
  --max-requests 20
```

- `--confirm-burn-assistant-quota`：确认本次运行消耗 Assistant 额度。
- `--max-requests N`：本次运行的请求硬上限（正整数）。脚本按用例清单顺序
  执行，达到 N 即停；建议单次活动 ≤20 次、灰区复测 ≤10 次（任务 0.5/0.7）。
- `--record-dir <dir>`：可选，缺省 `records/<YYYYMMDD-HHMMSS>/`。

前置环境变量：`GE_BEARER_TOKEN` 必填；`GE_PROJECT_ID`、`GE_APP_ID` 可选
（缺省走 `src/config.ts` 同款缺省值）。退出码：0=完成；2=参数缺失或非法；
3=`GE_BEARER_TOKEN` 未设置。

## 输出与 go/no-go 判据（与任务 0.6 逐字同口径）

脚本结尾打印逐用例分类（成功调用 / 误触发 / 恢复 / 泄漏 / 伪造）与总请求数，
并按统一口径给出结论：

- Go：严格成功率 ≥90% 且负例误触发 0/5；
- 灰区：成功率 80–90% 或 误触发 1/5 → 仅一次提示词修订 + ≤10 次复测，
  复测仍不达 Go 即 no-go；
- No-go：成功率 <80% 或 误触发 ≥2/5 或任一真实标记泄漏/伪造调用被接受；
- 离线切分 100% 与零标记泄漏是 Go 前提项（由 `npm test` 语料套件保证）。

报告汇总（含原始数据索引）由人工写入 change 目录 `probe-report.md`（任务 0.6）。
