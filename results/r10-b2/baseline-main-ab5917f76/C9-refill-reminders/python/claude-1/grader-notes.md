# C9-refill-reminders / b5805657 评分备注

- 整体质量高：一个 prescription 一个 Flow，ScheduleFirstReminder(解析) -> AwaitReminder(Timer 或 END_SIGNAL，ENDED_BY 锁下做发送决定) -> SendReminder(不加锁，稳定 reference 发 SMS) 循环，属于 rubric 第 2 项的设计 (2)；compile 和 visualize 都通过。
- unreadable 时间用了 rubric 接受的另一种做法：在更早的 Execute 中解析，失败就立刻发第一条并设 `schedule-status=unreadable`，不依赖 WaitFor failure policy。
- 最严重的 Dex 规则问题（不影响评分）：`AwaitReminder.wait_for` 用 `datetime.now()`（Worker 时钟）算第一条的延迟（flow.py:97），没有用 Dex 提供的 `context.first_attempt_at`；Worker 时钟有偏差时，第一条提醒会提前或推迟。
- refill 和 STOP 共用一个 `end_reminders(EndRequest(reason))` RPC，`reason` 是任意字符串且不校验，任何 Client 都能写入非法的结束原因；按等价机制判为通过。
- 自己加了业务规则：超过 366 天的时间被当作 unreadable（schedule.py:9,40），这条需求里没有；`SendGivenUp` 在 gateway 重试用尽后跳到下一条并计入 `failed-count`，这是合理的补充，但"可能已送达"的那条不计入 sent-count。
- rubric 没覆盖的地方：好的一面是 SendReminder 每次 attempt 都重新检查 ENDED_BY，比参考答案关得更紧；对已关闭 Flow 的 refill/STOP 也有处理；测试用 `skip_timer`，没有改生产间隔。不好的一面是上面提到的 Worker 时钟和 reason 不校验，rubric 都没有扣分。
- 可避免问题的 skill 指引：python/primitives.md 的 "Context values"（用 Context 提供的时间，不用 `datetime.now()`），以及参考设计里的 `first_attempt_at` 延迟计算；RPC 输入应在 RPC 内做业务校验，或者拆成两个领域 RPC。
- 9/9
