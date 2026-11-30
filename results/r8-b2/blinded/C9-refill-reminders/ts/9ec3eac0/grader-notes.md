# C9-refill-reminders / 9ec3eac0 评分说明

- 整体质量：结构清晰，单个 `PrescriptionReminderFlow`，`ScheduleReminders` 在 Execute 中解析时间（rubric 接受的替代方案），`SendReminder` 循环自身，WaitFor 用 `AnyOf(Timer, endSignal.forOne)`，SMS reference `${flowId}:reminder:${n}` 稳定，计数、结束原因、`UNREADABLE_TIME` 都可经 Client 读取；compile 与 visualize 均通过。
- 最严重的 Dex 规则违反（第 2 项）：`SendReminder` 的 `executeLockAttributes: [endReason.lock()]`（reminder-flow.ts:94）与 refill/STOP RPC 的 `lockAttributes`（reminder-flow.ts:193）是同一把锁，而 SMS 调用就在这个加锁的 Execute 里（含 5 次 executeRetry、每次内部 3 次 8s 超时发送）。Dex 在整个方法调用和重试退避期间都持锁，RPC 会收到 `RpcLockConflictError`；controller 只重试 40x250ms 后就抛错（controller.ts:92-104），患者的 refill/STOP 可能失败。
- 正确做法见 skill `dex-app-builder/SKILL.md` 第 275 行 "No external call under a lock that an RPC takes"：在加锁 Step 中决定并提交，再在下一个不加锁的 Step 中发短信；或者不加锁，接受已决定的一次发送（rubric 设计 (1)）。
- 次要问题：WaitFor 用 Worker 的 `Date.now()` 计算 Timer 延迟（reminder-flow.ts:102），而不是 Dex 提供的 `context.firstAttemptAt`；WaitFor 重试时延迟会变化，但仍是持久 Timer，rubric 不扣分。时区解析对被 DST 跳过的本地时间没有判为 unreadable，而是顺延到跳变之后（schedule.ts:35-38），也不在评分范围。
- rubric 未覆盖的好的点：发送失败走 60s 重试和 `ExecuteFailure.proceedTo(RetryLater)`，保证不会卡死；长时间中断后不连发（reminder-flow.ts:133）。
- rubric 未覆盖的坏的点：发送失败时无限 60s 重试且没有上限或告警；`failed-send-rounds` 等多出的 Attribute 增加了状态面。
- 8/9
