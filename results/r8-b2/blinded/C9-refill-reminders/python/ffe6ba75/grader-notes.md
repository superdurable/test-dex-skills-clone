# C9-refill-reminders / ffe6ba75 评分说明

- 整体质量：结构清晰，compile 与 `dexcli visualize` 均通过。一个 Flow 对应一次配药：`ScheduleFirstReminder` 解析时间，`DeliverReminder` 每次提醒用一个 durable Timer 回到自身。`Wait.any_of(END_SIGNAL.for_one(), Timer)` 加上显式 `has_timer_fired()` 检查，SMS reference 由 Flow ID 和提醒序号推导，并带 time zone 的确定性解析。
- 最严重的 Dex 规则违反：`DeliverReminder.execute` 持有 `END_REASON.lock()`（reminders.py:85）时调用外部 SMS gateway（reminders.py:108），而 refill/STOP 的 RPC `end_reminders` 也拿同一把锁（reminders.py:125）。发送及其重试（`execute_retry` 未设 `maximum_attempts`）期间，患者的 STOP 或续药会一直收到 `RpcLockConflictError`。controller 只重试 15 秒（controller.py:92-103），gateway 持续失败时 STOP 根本记录不进去。代码注释 "completes within this lock" 说明作者知道这一点，但仍选了这种做法。
- 次要问题：`wait_for` 用 Worker 时钟 `datetime.now(UTC)` 计算 Timer 延迟（reminders.py:90），没有用 Dex 提供的 `first_attempt_at`。不算 rubric 失败，但不符合 skill 里"不要读 wall clock"的倾向。refill 和 STOP 合成一个带 reason 参数的 RPC，可以接受。
- rubric 遗漏的点（好）：fake SMS 用 SQLite 模拟 gateway 去重和"发送后超时"，下次提醒按 gateway 接受时间加 72 小时。nonexistent 或 ambiguous 的本地时间都判为 unreadable。
- rubric 遗漏的点（坏）：Execute 收到既无 Timer 又无 end reason 的唤醒时会 raise `RuntimeError`（reminders.py:103），这条分支理论上不可达。
- 能避免失败的 skill 指引：`dex-app-builder/references/core/attribute.md` 第 48 行写明，Execute 声明了 RPC 也会拿的锁时，不要在这个 Execute 里调用外部系统，应在锁内决定并提交，在下一个不加锁的 Step 发送。第 50 行写明，业务接受"已决定的发送可以完成一次"时，可以不用锁。按任一条做，第 2 项都能通过。

rubric_passed/rubric_total: 8/9
