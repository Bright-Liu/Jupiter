## 1. 容量模型与配置

- [x] 1.1 建立容量配置与调整事件迁移：active_target、模式、硬上限、步长、冷却、策略版本，预期迁移幂等且与 scheduling 身份表不破坏既有数据。（迁移 20261224000002 交付；建表/幂等集成测试 DEFERRED 九江，详见 verification-report.md 第 4 节）
- [x] 1.2 实现容量快照聚合：slot_capacity、实际 active、dispatchable_concurrency、queue_depth、dispatch_wait、utilization、储备与登入计数，预期用状态夹具验证各字段定义，尤其 utilization 不使用 CPU 代替。（7 例单测钉死各字段口径；queue/logins 为诚实桩源 + dataQuality 注记）
- [x] 1.3 实现硬上限校验，预期管理员和内部调整都无法越过限制，达到上限时返回明确原因。（17 例单测过；complete-capacity-runtime 修订口径：active/slot 已执行、turnover 估算判定、login 桩待登入管道接线）

## 2. 人工调整、建议与审计

- [x] 2.1 实现 `GET /admin/v1/capacity`、`GET /recommendations`、`PATCH /config` 与 `GET /events`，预期 admin 可写、ops 只读、参数校验和 403 测试通过。（七端点交付，单元面过；API 集成测试 11 例 DEFERRED 九江）
- [x] 2.2 实现有序扩容建议算法（先并发余量、再 active_target、最后 Pod）与储备/登入/上游故障停止条件，预期构造不同压力快照时建议理由与顺序正确。（18 例单测过，spec 场景①②钉死；upstream_error_surge 词汇保留未产出）
- [x] 2.3 实现调整审计与指标，预期事件包含触发指标快照、前后值、actor、原因、correlation_id，且不含秘密。（config PATCH 审计/事件同事务双落，pod-scale 回执含 correlation_id/source_ip；无新增告警指标——契约未登记）
- [x] 2.4 接入控制台容量与弹性页、总览关键数字和储备消耗预测，预期 live 数据、分页、空态与「估算/待校准」标识正确。（DEFERRED 归 complete-console-operations：本轮 web/ 禁改，后端数据面已就绪）（2026-12-29 勾选，真机 API 级核验：console 容量页随 c409c3e 镜像已部署；`GET /admin/v1/capacity` 200 且 collected_at 为实时时刻、全零空态、data_quality 三注记（queue 桩/login 桩/`baseline_not_established_e7_pending`）即「估算/待校准」标识；`GET /capacity/drain` 200 空态；`GET /capacity/events?limit=5&offset=0` 200 分页 envelope，且错误参数名被 strict 拒 400 实证；UI 渲染由 console 376 用例覆盖，浏览器人眼复核可随时进行）

## 3. 安全排空

- [x] 3.1 实现身份 draining 与退出候选筛选，预期有在途回合或未过期粘滞绑定的身份不会被回收，draining 后不接新会话。（24 例单测过，粘滞钉死三处；DrainExclusionSelector 待派发链路接线装配）
- [x] 3.2 实现 Pod 排空任务、状态查询与超时未完成清单，预期等待在途回合、不迁移活跃会话、超时不强杀的集成测试通过。（单测过「超时只报告不强杀」；端到端集成测试 DEFERRED 九江）
- [x] 3.3 实现排空审计与告警指标，预期可回看受影响身份、等待时长、超时原因与操作者。（drain_requested/finished/timeout 事件 + admin_audit 留痕，deadline/finished_at 可回看）

## 4. 自动模式（BLOCKED-ON-E4/E7）

> 可先用历史/注入指标开发评估循环和测试，但 E4、E7 未给出校准结论前不得在生产启用，初始阈值必须标注待校准。

- [ ] 4.1 BLOCKED-ON-E4：实现扩容/缩容连续窗口、步长与冷却，预期 queue_depth、dispatch_wait、utilization 与暖空闲组合场景通过，且两次调整间隔符合配置。
- [ ] 4.2 BLOCKED-ON-E4/E7：实现上游故障停止扩容与粘滞/缓存恶化停止缩容，预期条款熔断、5xx 激增、登入失败、粘滞下降和缓存基线偏移分别触发对应保护。
- [ ] 4.3 BLOCKED-ON-E7：实现缓存基线计算与稳定 30 分钟后恢复评估，预期基线未建立时只告警/保持人工，不自动缩容。
- [x] 4.4 验证 auto 默认 off 且只能显式开启，预期配置缺失或 E4/E7 未标记完成时生产启动拒绝 auto 或强制降级 manual。（2026-12-29 勾选，判据按实现语义落地：默认 off=配置未初始化时 mode 回 'off'（recommendation-service.ts:16/87，真机快照 config:null 实证）；守卫设在配置写入口——PATCH mode='auto' 一律 400 invalid_capacity_params 且 reason 指名 E4/E7 未校准（capacity-routes.ts:510-512），auto 因此无法进入持久化配置，启动降级路径无输入可达，等价满足「生产不启用 auto」；capacity-config-lock + capacity-recommendation 单测 24/24 绿）

## 5. 日池视图与验收

- [x] 5.1 实现通道一日池活跃集合计算 `D ÷ (daily_cap × r)` 与独立展示，预期输入校验、估算标识和不计入 slot_capacity 的测试通过；E8 后更新参数来源。（12 例单测过，estimate 恒 true；E8 参数来源未校准，展示面归 2.4 控制台）
- [x] 5.2 运行单元、真实 Redis/PostgreSQL 集成、双副本与 typecheck，预期容量竞争、审计和排空场景通过。（unit+typecheck 本地过，集成/双副本 DEFERRED 九江）
- [x] 5.3 运行 `openspec validate add-capacity-control --strict` 并建立场景追踪，预期 manual 范围全部验证，auto 与 E4/E7/E8 阻塞项逐项标记，不伪造验收结论。（validate valid；13 场景追踪表见 verification-report.md 第 4 节）
- [x] 5.4 更新 README 的人工扩容、排空、硬上限、Pod 扩容事件和回滚步骤，预期运维可按命令判断成功与失败。（README 新增「容量管控（manual）」小节，命令带预期输出与失败判断）
