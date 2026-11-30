# 6f16dac1 / C9-refill-reminders 评分说明

- 整体质量高：一个 Flow 一张处方；`DecideReminder` 用 `AnyOf(Timer, END_SIGNAL.for_one())` 等待，Execute 在 `ENDED_REASON` lock 下先查结束原因、再显式检查 `has_any_timer_fired()`，然后把发送交给不持锁的 `SendReminder`。这正是 rubric 第 2 项的设计 (2)，`SendReminder` 发送前还会再查一次结束原因。
- 无法读取的时间走了 rubric 认可的替代设计：在前面的 Execute 里解析，失败时写 `schedule-problem` 并把首次提醒时间设为 now，`DecideReminder` 的 WaitFor 用 `skip_immediately` 立即发送。之后按 3 天间隔继续，run 不会失败也不会无限重试。
- SMS reference 是 `<flowId>-reminder-<occurrence>`，occurrence 是已提交的 Step 输入，重试时不变。`reminders-sent` 只在网关成功后加一。
- 没有严重的 Dex 规则违反。WaitFor 和 Execute 用 Worker 时钟（`now_ms()`）算延迟和排期，skills 明确允许用当前时间"compute a schedule"。所以虽然不如参考答案用 `first_attempt_at` 干净，也不判失败。
- rubric 没覆盖的问题：(1) 自创业务规则：超过 730 天的时间算作"unreadable"并立即发送，prompt 里没有这条（schedule.rs:36）；(2) 发送重试用尽（6 次/15 分钟）后跳过这一次提醒，只给 `failed-count` 加一（flow.rs:271-280），等于静默丢掉一条提醒，prompt 没要求这样做；(3) DST gap 顺延 1 小时，参考答案是判为 unreadable，不计分；(4) `next_cycle` 停机恢复后跳过错过的提醒，不集中补发，这个设计合理。
- rubric 没覆盖的优点：end RPC 先到者为准并返回 `newly_ended`，controller 对 `RpcLockConflict` 做有限次退避重试，对已关闭的 Flow 返回已存的结束原因；Flow timeout 显式设为 0（SDK 里表示关闭超时）。
- skills 建议：rubric 没有失败项。第 (1)(2) 条是业务取舍，baseline skills 里没有直接针对它们的条文，应该在需求确认阶段把它们当作待决事项提出，不要直接写进代码。时间计算可以参考 rust/primitives.md:437 提到的 `first_attempt_at`。
- 9/9
