# C9-refill-reminders / d94b31bb 评分笔记

- 总体：Python 方案结构清楚，编译和 `dexcli visualize` 都通过。每个 fill 一个 Flow；`PrepareReminderSchedule` 在 Execute 里解析时间（rubric 接受的替代设计）；`SendRefillReminder` 用 `AnyOf(END_NOTIFICATION, Timer)` 循环到自身；SMS reference 稳定为 `<flowId>:sms:<n>`。9 条 rubric 全部通过。
- 最严重的 Dex 规则偏差：后续提醒的 Timer 不是每次新起的 `Timer(3 天)`，而是在 `wait_for` 里用网关返回的 `accepted_at + INTERVAL` 减去 Worker 时钟 `datetime.now(UTC)` 反推剩余时间（`refill_reminders.py:99,126`）。这正是 SKILL.md 说的 "Never re-derive the remaining time from a stored timestamp"。它还混用了外部网关时钟和 Worker 时钟。首次提醒也用 Worker 时钟，没有用 Dex 提供的 `first_attempt_at`。实际节奏仍约为 3 天，所以第 1 条判通过。
- Execute 不直接检查哪个 Condition 触发，而是检查持久化的 `ENDED_BY`（`refill_reminders.py:106`）。RPC 在同一次提交里写 `ENDED_BY` 并发布 Channel，所以行为正确，第 2 条判通过。但它偏离了 skill 的 "check which Condition fired"。
- rubric 没覆盖的问题（不利）：`execute_retry=RetryPolicy(total_duration=20s)`（`refill_reminders.py:95`）把默认 4 小时的重试预算缩到 20 秒。SMS 网关中断超过 20 秒，`FAIL_FLOW` 就会让一个要跑几个月的提醒 Flow 永久失败，而且 `ended-by` 为空。skill 的 "Check the default retry total duration" 一节已提醒要按业务核对这个值。
- rubric 没覆盖的问题（不利）：方案给 SMS 网关虚构了一个 `stop` 接口（SQLite 里的 stops 表），RPC 在持有 `ENDED_BY` 锁时调用这个外部系统（`refill_reminders.py:156`）；"不发送"和计数对账都依赖这个虚构能力。题目里的网关只按 reference 去重，而且要求 stub 返回固定结果。skill 的 "An accepted grace takes no lock"（stop RPC 不加锁，只发布并回复 received）和 "No external call under a lock that an RPC takes" 都给出了更简单的做法。
- rubric 没覆盖的问题（中性）：夏令时重复的本地时间被当成不可读，会立即发送（reference 取较早的时刻），README 里写明了这个假设。Flow ID 用 sha256 哈希，可读性差，但确实由 fill 派生。
- rubric 没覆盖的优点：controller 用 `request_id`、`ignore_already_started` 和 `DISALLOW` 保证启动幂等；遇到 `RpcLockConflictError` 时有界退避重试，并复用同一个 request ID；Flow 结束后，refill 或 STOP 仍返回最终原因。
- 如果遵循 skill：用新起的 `Timer(3 天)` 加 `first_attempt_at` 可以避免时钟反推；保留默认重试预算，或配置 execute failure 路由，可以避免 Flow 失败；按 accepted grace 模式写 stop RPC，可以去掉虚构的网关 stop 和 RPC 内的外部调用。

rubric_passed/rubric_total = 9/9
