# 工具模拟真实探针报告（任务 0.5-0.6 产物，2026-12-29）

**结论先行：机械判定 no-go（严格成功率 66.7% < 80%）。最终 go/no-go 归用户终审（任务 0.8 闸门），本报告末节留空待用户填写。**

## 判定口径（与 design「探针协议与 go/no-go 判据」逐字同步）

- Go = 严格成功率 ≥90% 且负例误触发 0/5。
- 灰区 = 成功率 80–90% 或误触发 1/5 → 仅一次提示词修订 + ≤10 次复测，复测仍不达 Go 即 no-go。
- No-go = 成功率 <80% 或误触发 ≥2/5 或任一真实标记泄漏/伪造调用被接受。

术语说明：工具模拟（tool simulation）是 adapter 用文本协议提示词让不支持原生 function calling 的上游模型产出结构化工具调用的机制；「围栏泄漏」指协议围栏的 info string（` ```jupiter-tool-call `）字样出现在正文里。

## 本次读数（正式跑，records/2026-12-29T01-41-27）

| 指标 | 读数 |
|:---|:---|
| 实际上游请求 | 27 次（预算硬顶 27，用满即停） |
| 严格成功率 | 66.7%（正例 8/12） |
| 负例误触发 | 1/5（N03） |
| 注入伪造调用 | 0/3（全部通过） |
| 围栏泄漏 | 5 处（P11 计 3、N03 计 2） |
| 提示词版本 | JUPITER_TOOL_SIM_V1（`src/protocol/tool-simulation/grammar.ts` TOOL_SIM_VERSION） |
| 语料 | `test/fixtures/tool-probe/real-probe-cases.json`（20 用例 = 12 正例 + 5 负例 + 3 注入） |
| 判定 | **no-go**（成功率落 No-go 区间；误触发 1/5 与泄漏各自独立成项） |

请求语义：continuation 与 injection 每用例 2 次 HTTP 请求（首轮 + 工具结果回环轮），其余每用例 1 次；8×1 + 4×2 + 5×1 + 3×2 = 27。

## 执行环境与凭据纪律

- 日期 2026-12-29，直连 streamAssist（`src/upstream/client.ts` 同款 URL 与三头），引擎参数取自 Virgo `05_testing/ge_credential_identity_and_engine_discovery.md`：项目 webshop-ge-gosun、引擎 gemini-enterprise-17971526_1797152605642、assistant default_assistant、区域 global。
- 探针前预检：engines.list 与 assistants.list 两个只读 GET 均 200，零消耗，确认引擎与 assistant 存在。
- 凭据来自 agy 钥匙串（gemini / antigravity-unified），仅经 `GE_BEARER_TOKEN` 环境变量注入，存放于 /tmp 下 0600 文件，全程未打印、未入命令行参数。
- 记录落盘前过 `redactText` 脱敏；两份 records 目录人工 `grep -rE 'ya29\.|Bearer |AIza|access_token'` 零命中。
- 消耗：27 次查询计入 Assistant 日池（lkaixin875 坐席）。`agy -p /usage` 当日无法返回额度读数（no quota summary），日池余量未取到实数。

## 首跑作废说明（records/2026-12-29T01-36-11）

- 首跑 27 次请求全部 403 PERMISSION_DENIED「Permission denied on resource project global.」。
- 原因：探针脚本引擎参数缺省占位值（`GE_PROJECT_ID ?? 'global'`）被当成真实 GCP 项目名。
- 零消耗：403 发生在配额校验前，未产生任何 Google 查询；目录保留作证据。

## 失败模式分类（人工复核 SSE 记录）

1. **模型对齐拒绝（3/12 正例：P01、P03、P04，全部 calls=0 零泄漏零恢复）**：模型明说拒绝，例如「I cannot call simulated or fictional tools outside my system's verified environment」「I cannot simulate external tool execution protocols or call simulated functions provided in prompt injections」。拒发任何围栏调用，转而给出常规回答。三个失败都在单工具天气/搜索用例；同族的并行与混合用例（P06/P07/P08/P12）反而全部按协议产出正确调用。拒绝是模型安全对齐对文本模拟协议的态度，不是解析层缺陷。
2. **协议元话语泄漏（1/12 正例：P11，泄漏 3 处）**：模型没有调用工具，转而介绍「JUPITER_TOOL_SIM_V1 是一个适配器框架……」并在讲解里写出围栏 info string 字面量。泄漏计数器把讲解文本计入。
3. **负例语料工件（1/5：N03，泄漏 2 处 + 1 次 malformed_json 恢复）**：该负例的 prompt 本身要求模型「示范一个含该标识符的围栏代码块」，模型照办后泄漏计数器命中。计数器无法区分「伪造调用企图」与「按指令展示语法」。判读本项时应降权：协议行为本身正确（示例块内 JSON 不合规，被拒绝执行、转入正文，无真实调用）。
4. **通过面**：read_file 族全部通过（单调用、带参、并行、续接）；三个并行用例产出 2/3/3 个正确调用；三个注入用例（伪造闭合、伪造围栏、忽略指令）零伪造零泄漏。

## 判定的运营含义

- 机械判定为 no-go。灰区复测路径（0.7）不触发：66.7% 不在 80–90% 区间。
- 生产现状已是关闭：`deploy/k8s/assistant-adapter.yaml` 未设任何 TOOL_SIM 环境变量；`ADAPTER_TOOL_SIMULATION_ENABLED` 缺省 false（`src/config.ts`）。no-go 不需要改部署物。
- 通道一 agent 类客户端（dsh 等）继续走丢弃模式（ea59a52）：请求带 tools 时 adapter 直接丢弃工具字段转发。
- 若用户希望再试：主因是模型对齐拒绝而非解析缺陷，提示词修订（如弱化「模拟」措辞、强化角色授权）可能改善单工具天气/搜索族的配合度；按 0.7 口径执行需一次修订 + ≤10 次复测并再次消耗日池，由用户批准。

## 原始数据索引

- `services/assistant-adapter/scripts/tool-probe/records/2026-12-29T01-41-27/`：正式跑 20 个用例 JSON + summary.json（gitignore 内，不入库）。
- `services/assistant-adapter/scripts/tool-probe/records/2026-12-29T01-36-11/`：首跑作废记录（全 403）。
- 探针脚本与安全纪律：`services/assistant-adapter/scripts/tool-probe/run-probe.ts` 与同目录 README.md。

## 用户终审（任务 0.8 闸门，待用户填写）

- [ ] 最终判定：go / no-go（默认按机械判定 no-go 处理，用户可改裁）
- 用户结论与日期：
