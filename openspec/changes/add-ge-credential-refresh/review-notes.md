# 评审记录（2026-12-28）

- 评审方式：受用户委托代评（平台门控域组）；默认安全姿态与用户门完备性核实通过（无可被自动化误执行的真实付费/凭据路径）。
- 结论：⚠️ 通过但需修 → P2 逐条（已修落点/记录保留）。
- 实施放行：闸门已撤；BLOCKED-ON-USER（路线裁决）与真机项仍是硬门；不 push；真实外部调用 mock。

## 事实基线核实（评审前置）

- add-observability-stack 已有完整四工件（proposal/design/tasks/spec，tasks 42 项全部未勾选）；其 tasks 3.16 已登记 GE 凭据告警规则 `JupiterGeTokenRefreshFailing`（刷新失败 counter 与剩余 <600s 两分支），标注 blocked-by 本 change。
- 通道一凭据红线复核通过：数据库/Redis/日志/指标不存 OAuth 明文与 refresh_token，Redis 锁只存随机 owner；mock OAuth 端点单测与 fastify inject 是验收主体，真机项全部 BLOCKED-ON-USER。

## P2（建议级，已修）

- P2-6 spec「两副本并发轮换互斥」场景 THEN 含绝对化表述（「不发生 invalid_grant」在持锁副本回写前崩溃的窗口内无法保证，不可测）：已改为可测不变量「非持锁副本 MUST NOT 与持锁副本并发用同一 refresh_token 刷新」，并显式声明持锁副本回写前崩溃的兜底（锁超时接管、只读刷新、失效态告警与 runbook）不属本场景保证。落点：specs/ge-credential-lifecycle/spec.md 同名场景 THEN；design.md D4 新增「互斥保证的边界」条目，口径与 spec 一致。
- P2-7 add-observability-stack 过期表述（「目前只有占位目录」「越权改空占位 change」）：proposal.md「明确外部依赖」条、tasks.md 4.3、design.md D9 与 Open Questions 告警节奏条已按实况改写（已立项完整四工件；GE 告警规则在其 tasks 3.16 登记 blocked-by 本 change，规则文件仍归其 change 产出）。

## 保留的硬门（未解除）

- tasks 第 0 组路线裁决 BLOCKED-ON-USER：A（自有 GCP OAuth 客户端）/B（gcloud ADC）/C（借用 agy 凭据）必须由用户书面拍板并回填 design「路线裁决记录」；未填写前 0.2 之后全部任务保持 blocked，任何会话不得自行选路开工。
- 路线 C 禁令不变：未出现用户书面承担合规风险且 Virgo T5 裁决正式更新前，不提供该路线的代码、提取脚本、部署模板或实测任务；严禁提取/使用 agy refresh_token 或二进制内 client_secret 做实测。
- 组 5 真机项（首次真实刷新、invalid_grant 失效演练、轮换回写验收）BLOCKED-ON-USER。
- 实施会话不 push；真实凭据操作只由用户执行，真实外部调用一律 mock。
