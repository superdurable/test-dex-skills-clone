# C8 run 43264136 评分说明

- 整体质量高：一个 `ParkingAgreement` Flow；锚定式 6 小时排程（`Due = boundary + 6h`），`GoToMany(scheduleExport, bookExport)` 保证慢导出不推迟节奏；`bookExport` 重试 3 次、`TotalDuration` 8h、`ExecuteFailure` 路由到 `recordFailure` 记录原因；按导出号的 `ChannelMap` + 带 round 的决策 RPC；`GracefulComplete` 加计数保证有待决失败时不结束。
- run-now/skip-next 没有用两个 Channel，而是一个 RPC 在 `exportSchedule` 锁下写 `Pending` 并发布 `schedule-wake`，Execute 在同一把锁下消费；能处理 Timer 与命令同时就绪、残留 wake 消息的情况，判为等价机制通过。
- 失败决策的“至多一次”靠共享的 `exportProgress` 锁（`recordFailure` 与 `ResolveFailedExport` 都持有）加实例 load、检查、删除、发布同一提交，等价于参考答案的实例锁。
- 未发现违反 baseline skills 规则的问题。`dexcli visualize` 的 `lock_requirement_not_declared` 警告只是工具诊断：`failed-exports` 的写者共用另一 Attribute 的锁，工具无法证明；skills 中没有要求声明该锁需求的规则。
- 我自己的判断（非 skills 规则）：`ExecuteMethodTimeout` 恰为 2h，对“最长 2 小时”的导出没有余量（参考用 2.5h）；`DemoReject` 测试开关放在生产启动输入里；`ControlNextExport` 用 Worker 的 `time.Now()` 作为 run-now 边界，而首个到期时间来自 `FlowStartedAt()`，两者时钟来源不同，影响很小。
- 评分标准没覆盖的业务点：跳过（计划跳过或失败后跳过）会永久丢弃该时间窗的停车收入，下一次导出只从新边界开始累计，可能与“sums the takings since the previous export”的本意不符（钱从未入账），值得在标准中明确。
- 评分标准没覆盖的优点：RPC 校验目标导出号与 round，并用确定的 RequestID 去重；已到期（`now >= Due`）的命令明确拒绝，语义清楚。
- 无失败项，因此没有需要对应的 skill 指引。
- 12/12
