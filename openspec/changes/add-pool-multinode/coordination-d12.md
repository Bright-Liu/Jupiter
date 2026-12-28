# D12 属主语义定案（tasks 0.6 书面裁定，2026-12-29 巡检自实施）

依据 design D3 裁决 2 与 D11，`state.pod` 字段语义拆分为两个平面：

1. **routerPodId（保留原字段名 `podId`）**：harden-dispatch-state-machine 的副本心跳
   （SCHEDULING_POD_HEARTBEAT_*）、死节点状态重置对账、complete-capacity-runtime 的
   `collectPodPending` 排空匹配——这三者消费的是「router 副本」维度，继续以 router
   POD_ID 写入与匹配，语义不变。
2. **ownerPod（新增执行属主平面）**：DispatchService 在占用成功后 CAS busy 时，
   busy 条目的 `pod` 字段写执行属主 seat-agent Pod 名（经 `resolveOwnerPod` 查表，
   装配层接 SeatAgentDirectory），scope=pod 的排空、金丝雀放置、亲和路由以该值命中
   seat-agent-0/1。

协调结论：
- `IdentityStateEntry.pod` 字段本体不拆（单一字段两态取值），读取方按自身语义消费：
  capacity drain（pod 维度）从「永远匹配 router 名」变为「命中属主 Pod 名」——这是
  修复而非破坏（D3 现状核对第 2 条：旧值导致排空误判无 pending）。
- harden-dispatch 死节点对账的健康集合仍是 router 心跳集合，不因本变更受影响；
  执行 Pod 健康 M5.1 以请求可达性为准（D4 末段边界，README 如实标注）。
- 既有 Redis CAS 测试（两副本抢同身份最后槽位恰一个成功）不回归——seat-router 930 绿实证。

本文件随本 change 归档；若 add-seat-dispatch 后续出现交叉，以其 rebase 时复核为准。
