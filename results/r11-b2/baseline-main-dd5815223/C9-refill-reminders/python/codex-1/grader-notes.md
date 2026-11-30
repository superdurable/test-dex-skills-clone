# C9-refill-reminders / 7b5fbdc4 评分说明

- 整体质量较高：一个 Flow 对应一张处方，首次提醒用由解析时刻算出的 durable Timer，之后每次 `go_to(SendRefillReminder)` 配 3 天 Timer；`AnyOf(Timer, REMINDERS_ENDED.for_one())` 加显式 `has_timer_fired()` 检查；SMS reference 由 `flow_id` 和提醒序号派生；不可读时间立即发送并设 `first_reminder_unreadable`。compile 和 visualize 都通过。
- 最严重的 Dex 规则违反：`SendRefillReminder` 的 Execute 持有 `reminder-state` 锁（`reminder_flow.py:119`），并在锁内调用 SMS gateway（`reminder_flow.py:141`），而 refill/STOP 的 RPC `end_reminders` 也拿这把锁（`reminder_flow.py:165`）。发送及其重试期间，患者的 refill 或 STOP 会因 lock conflict 失败。dexcli 的 `locked_method_external_call` 警告已经指出这一点，作者却在 controller 里用 20 秒的 `RpcLockConflictError` 重试循环（`controller.py:71-82`）绕过，没有改设计。
- 本可避免的方法：按 SKILL.md "No external call under a lock that an RPC takes" 和 `references/core/attribute.md:48`，在加锁的 Step 里做决定并提交，再到下一个不加锁的 Step 里发 SMS；或者直接去掉 Execute 锁，采用 rubric 的设计 (1)（已决定的发送可以完成）。
- 设计可接受的偏差：用一个 Channel 和一个带 `EndReason` 参数的 RPC 代替两个 RPC/Channel（rubric 列为不计分的替代方案），业务上等价。
- rubric 未覆盖：`wait_for` 用 `datetime.now(UTC)` 算剩余延迟。这只是相对延迟的重算，WaitFor 重试仍会到达同一个 `due_at`，不是身份标识，可接受。下一次到期时间 `next_due` 在 Execute 里用墙钟计算，所以 Execute 重试时它会略有漂移，属于可容忍的范围。DST 缺口或重叠的时间也按不可读处理，这一点合理。
- rubric 未覆盖：`ScheduleFirstReminder` 同样持有 RPC 也拿的锁，但锁内没有外部调用，没有问题。controller 用 `IdReusePolicy.DISALLOW` 加内容哈希 `request_id` 做幂等启动，做得好。
- 结果：8/9
