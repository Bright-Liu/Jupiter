## Context

2026-12-22 并行拆分决定：控制台独立成 change，mock 先行。原型九页 24 张记录列表已全部挂通用分页器（Jupiter 提交 a169065），策略参数、判定对照等 8 张固定参照表不分页，这是已定边界。页面视觉与信息结构以原型为基准；生产实现用组件化前端替换单文件原型技术，不复制「演示 N 行，全量 M」这类原型演示文案。

add-platform-foundation 的最小管理页同步移出本 change 承接：其管理 API（callers、keys、audit）是接入方页的接线目标。

## Goals / Non-Goals

**Goals:**

- 九页与全部子视图、深链、分页在 mock 模式下完整可用。
- 接入方页 live 接线，安全边界（token 内存、一次性 key、ops 只读）落实。
- 页面目录分片，任务可并行派发给 subagent。

**Non-Goals:**

- 不做后端 API。
- 不做员工治理功能（禁止项见 proposal）。
- 不做移动端适配（桌面管理台）。

## Decisions

### D1: 技术栈 Vite + React + TypeScript + Vitest

九页约 24 张列表与 40 余个组件，单文件原型技术不可维护。不引入 UI 组件库与重型状态库：沿用原型自绘样式，状态用 React 内置（fetch + useState/useReducer），路由手写 hash 路由保持深链格式与原型一致。测试用 Vitest + @testing-library/react，与 seat-router 的 Vitest 选型一致。

### D2: 目录分片与并行任务

```
web/console/src/
  router/            # hash 路由与深链解析
  pagination/        # 通用分页器
  api/               # 数据层：接口定义、mock 实现、live 实现
  pages/
    overview/ pool/ policy/ capacity/ channels/
    ledger/ requests/ alerts/ callers/
```

每个 `pages/<页>/` 自持组件、fixtures、测试；跨页共享只有 router、pagination、api 三个目录。任务按页分组派发，目录不相交；跨页共享目录只在骨架任务（第 1 组）改动。

### D3: mock/live 数据层

`api/` 定义每个页面的数据接口；mock 实现从本页 fixtures 读数并模拟分页过滤；live 实现调用真实 API。`VITE_API_MODE=mock|live` 切换。fixtures 类型对齐 contracts（管理 API OpenAPI、台账事件 schema）。live 模式下未接线的页面返回明确的「后端未就绪」占位响应。

### D4: 角色与凭证

- mock 模式：页面提供 admin/ops 角色切换，供演示与测试。
- live 模式：管理员输入 token 只存内存变量，刷新后重新输入；不写 localStorage、sessionStorage、cookie。
- ops 识别：live 模式下写操作收到 403 时降级为只读视图。服务端权限始终是权威，前端隐藏写操作只是展示层优化。

### D5: 一次性 key 展示

创建或轮换 key 的明文只在一次性结果区域渲染，提供复制按钮（Clipboard API，失败时允许手动选择）。区域关闭或路由离开后组件状态清除，不进入任何持久化存储。

### D6: 接线时序

接入方页 live 接线依赖 add-platform-foundation 管理 API 就绪（其 SDD Task 4）。其余页的接线任务在对应后端 change 落地后追加，不在本 change 范围。

### D7: worktree 纪律

并行执行时本 change 独占 `web/console/`；worktree 内独立安装依赖，不软链主检出 node_modules；前端测试与类型检查在主检出跑。

## Risks / Trade-offs

- 原型是假数据终态，真数据形态（如台账字段实际可得性）可能与原型列有出入：接线任务允许调整列，页面骨架与分页约定不变。
- mock 先行可能掩盖真实接口的可用性问题：依赖 contracts 契约与各后端 change 的契约测试兜底。
- 手写 hash 路由比框架路由少功能：九页单层深链足够，复杂嵌套路由出现时再评估。

## Open Questions

无。
