# C9-refill-reminders / 0f2d934d 评分笔记

- 整体质量：较高。设计和 reference 不同，没有 Channel，用的是单个 RPC `EndReminders(reason)`。它在 `reminder-status` 锁下写 `end_reason`，并 `cancel_step` 三个 Step；`ScheduleReminder` 和 `SendReminder` 的 Execute 都持同一把锁，并重新检查 `end_reason`。这套设计满足「停止后不再新发」和「能看出停止原因」。reference 稳定（`sha256(flow_id)-n`），504 按已送达处理；services 日志没有重复 apply。
- 最严重的 Dex 规则问题：`SendReminder` 在 RPC 也要拿的锁下调用 SMS（SKILL.md:369 的 Must，visualize 报 `locked_method_external_call`）。作者把持锁时间压到约 12s 以内：5s HTTP 超时、单次尝试、失败后进入无锁的 `RetryReminder`。RPC 的 `lock_wait` 是 20s，controller 遇到 `RpcLockConflict` 时用同一个 request ID 重试 30s。这符合 Must 的 Unless 分支和 rubric 的 recovery 条款，所以第 2 项判 pass，但更干净的做法仍是「锁下决定，下一个无锁 Step 发送」。
- 第二个问题：结束后 Flow 永不 close。RPC 的 `cancel_step` 和 `dead_end` 都会让 Flow 保持 running、没有活动的 Step（step.md:85,91）。SDK 文档说 `dead_end` 只在之后会被 RPC 恢复时使用。README 说这样做是为了防止同一 fill ID 被重新启动，但正规做法是 `graceful_complete` 加 DISALLOW 的 ID reuse 策略。rubric 没有对此计分。
- 首个 Timer 的 delay 用 Worker 的 `Utc::now()` 计算，没有用 `first_attempt_at`，Worker 之间的时钟偏差会让提醒轻微偏移；rubric 没有要求。
- 第 5 项用的是 alternative：解析放在 controller 里，结果经 `initial_attribute` 传入。如果不经这个 controller 启动，缺少初始 Attribute，WaitFor 的 `get_required` 会让 run 失败；rubric 没覆盖这一点。
- `.single()` 把 DST 重复的本地时间也当作 unreadable，会立刻发送，而 reference 取较早的时刻；这类边界不计分。
- rubric 没覆盖的优点：`unconfirmed_reminder` 让药师能看到送达结果未知的那一条；controller 的 start request ID 由输入的哈希生成，并加了 `ignore_already_started`。
- rubric 没覆盖的缺点：`RetryReminder` 在持续 4xx 时每 30s 无限重试，没有上限，也不报告。
- 能避免上述问题的 skill 指引：SKILL.md:369 和 self-check.md:37（锁下决定、无锁 Step 发送）；step.md:91（最后一个分支用完成决策关闭 Flow）；rust/primitives.md 的 `first_attempt_at()`。
- rubric_passed/rubric_total: 9/9
