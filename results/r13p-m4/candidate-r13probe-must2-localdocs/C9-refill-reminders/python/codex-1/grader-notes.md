# 7b04972c / C9-refill-reminders 评分说明

- 整体质量高：一个 `PrescriptionReminderFlow` per prescription，`ScheduleFirstReminder` 在 Execute 中解析时间（rubric 允许的替代方案），`WaitForReminder` 用 `AnyOf(Timer, end-requested)` 等待，`SendReminder` 在 Execute 中调用真实的 SMS 服务，reference 为 `<flowId>:<n>`，services-summary 没有重复 apply。
- 结束判断不是显式检查 Timer，而是在 `WaitForReminder.execute` 中持有 `end-reason` 锁检查 Attribute；RPC 在同一锁下写 Attribute 并 publish，因此等价于 rubric 的设计 (2)，SMS 调用在不持锁的下一个 Step 中，不会让 RPC 撞锁。
- 失败处理比参考答案更完整：`SendReminder` 有有限重试，耗尽后 `on_execute_failure_proceed_to(RetryUnconfirmedReminder)`，1 分钟持久等待后以同一 reference 重发，并暴露 `delivery-unconfirmed`。
- 没有明显的 Dex 规则违规。次要问题：`WaitForReminder.wait_for` 用 Worker 时钟 `datetime.now(UTC)` 计算 Timer 时长（reminder_flow.py:95），而不是 Dex 提供的 `first_attempt_at`；Worker 时钟偏差会直接影响提醒时间。
- 结束后用 `dead_end()`，Flow 永远保持运行（README 说明是为了保留 Disallow 去重，超过关闭 run 的 retention）。这符合 skills 中“去重只在 run 存在时有效”的说明，但会留下大量长期空闲的 run，rubric 未覆盖。
- DST 重复时刻被当作 unreadable 立即发送（参考取较早时刻），属于未计分的边界差异，README 已写明假设。
- rubric 未覆盖的好的方面：RPC 幂等（重复 refill/stop 返回已记录原因）、controller 对 `RpcLockConflictError` 做了有限重试、解析能处理 9999 年溢出和非法 zone。
- 如果遵循 Python primitives.md 中“用 Context 提供的时间，不用 `datetime.now()`”的指引，可避免 Worker 时钟依赖。

rubric_passed/rubric_total: 9/9
