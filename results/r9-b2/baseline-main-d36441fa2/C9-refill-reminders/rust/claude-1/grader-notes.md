# C9-refill-reminders / 9e479092 评分笔记

- 总体质量：高。编译和 `dexcli visualize` 均通过。一个 Flow 一个处方；Timer 驱动首次提醒和每 3 天的循环；refill 与 STOP 合并为一个带 `EndReason` 负载的 `EndReminders` RPC，在 `END_REASON` 锁下写 Attribute 并 publish 到 `end-signal`；`SendReminder` 不持锁，先查 `END_REASON` 再查 `has_any_timer_fired()`，然后才发短信。SMS reference 用 `<flow id>-reminder-<n>`，重试时不变。
- 无法读的时间用 rubric 认可的替代方案：先在 Execute 中解析，`delay=0` 时用 `Wait::skip_immediately()` 立即发送，`first-time.outcome="unreadable"` 可由 Client 读取。
- 最严重的 Dex 规则问题：无。在 Execute 里用 Worker 时钟（`now_unix()`）算首个延迟，符合 SKILL.md 中“Reading the time to ... compute a schedule is fine”，不算违规；参考答案用 `first_attempt_at`，略稳一些。
- rubric 没覆盖的地方（好）：`ignore_already_started` + 带完整请求的 request ID；Flow 结束后 refill/STOP 返回谁结束的；先到者胜，后到者得到胜者；Execute 每次重试都重新检查 `END_REASON`，让“已决定的发送”窗口更窄。
- rubric 没覆盖的地方（不足）：`on_execute_failure_proceed_to(RecordSendFailure)` 在 6 次或 15 分钟后跳过这次提醒。若网关是“发出后超时”且一直超时，患者其实已收到，但这次记进 `send-failures`，不记进 `reminders-sent`，计数可能偏低。用一个 RPC 加枚举代替两个 RPC，业务上等价。
- 测试中 `skip_timer(..., TimerId::ConditionIndex(0))`，而 Timer 是 `any_of` 的第 2 个 Condition，索引可能不对。只影响测试，不计分。
- 可避免问题的 skill 指引：网关重试耗尽时，按 step.md “Configure the method policy” 选失败路由，并让计数语义与业务一致（例如不设上限地重试幂等发送，或把失败也视为可能已送达）。
- rubric_passed/rubric_total: 9/9
