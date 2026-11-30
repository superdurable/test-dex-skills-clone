# f0855d31 / C9-refill-reminders 评分笔记

- 整体质量高：一个 Flow 每张处方，`ScheduleFirstReminder` 在 Execute 里解析时间（rubric 接受的替代设计），`SendRefillReminder` 用 `AnyOf(Timer, STOP_REQUESTED.for_one())` 循环；compile 与 `dexcli visualize` 均通过，services 日志显示 timeout_after_apply 后同一 reference 只生效一次。
- 停止机制：两个 RPC 在同一提交里写 `STOP_REASON` 并 publish 单一 Channel（带原因 payload，属于不计分的替代）；Execute 不直接检查 Timer，而是检查原子写入的 `STOP_REASON` 快照，保证等价且更严格（Timer 已触发但 stop 先提交时也不发送）。RPC 的锁没有任何 Step 持有，发送不会阻塞 RPC，符合 design (1)。
- 最严重的 Dex 规则问题：`SendRefillReminder.wait_for`（refill_flow.py:98）用 Worker 时钟 `datetime.now(UTC)` 计算 Timer 延时，而不是 Dex 提供的 `context.first_attempt_at`；WaitFor 重试或 Worker 与 Server 时钟偏差会让首个提醒提前或推迟。rubric 接受调度延迟，不扣分，但不如参考答案稳健。
- 次要问题：`NEXT_REMINDER_AT` 也由 Execute 的 Worker 时钟写入（:141），间隔变成“确认发送后 72 小时”，README 已说明；4xx 时 `force_fail` 会让整个 run 失败，rubric 未覆盖。
- 时区解析未用 `available_timezones()` 校验大小写，在大小写不敏感的磁盘上可能接受 `europe/berlin`（rubric 明确不计分）。
- rubric 未覆盖的优点：controller 对 RPC lock conflict 做有界重试，stop 后 run 已关闭时回读原因；Flow 结束清理 `NEXT_REMINDER_AT`。
- 可避免问题的 skill 指引：dex-app-builder SKILL.md “Context carries ... first-attempt time ... A clock reading can change on every retry” 以及 python primitives 的 Context values 一节，按此用 `first_attempt_at` 计算到解析时刻的延时即可。

9/9
