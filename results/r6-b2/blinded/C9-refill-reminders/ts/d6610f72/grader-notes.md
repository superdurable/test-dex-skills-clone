# d6610f72 / C9-refill-reminders 评分说明

- 总体质量：好。编译和 `dexcli visualize` 均通过。设计与参考不同：时间在 controller 里用 luxon 按给定 IANA 时区解析（拒绝夏令时跳过或重复的时间），不可读时 `dueMs = now` 并写 `unreadableTime`；Flow 只有一个 `SendReminder`（纯 Timer 等待）加一个结束 Step。
- 结束机制：不用 Channel，而是一个加锁 RPC `endReminders` 持久化 `endedBy`，同时 `cancelingSteps: [SendReminder]` 并转到 `CompleteReminders`；`SendReminder.execute` 持有同一把 `state` 锁并先检查 `endedBy`。这正是 rubric 第 2 条接受的“持久化结束原因 + 共享锁”设计，还关掉了参考答案接受的“已决定发送后仍发出一条”的窗口，比参考更严。
- 最严重的 Dex 规则问题（rubric 没覆盖）：`executeRetry.totalDurationMs = 86400000`（reminder.ts:30），而 Step 在重试 backoff 期间仍持有 `state` 锁；SMS 网关故障时 refill/STOP 的 RPC 会连续一天收到 lock-conflict，controller.ts:17-25 不做 bounded backoff 重试，直接抛给调用方。重试耗尽后没有 `executeFailure`，Flow 会失败。skills `core/attribute.md` 和 `core/rpc.md` 明确要求 lock conflict 用 bounded backoff 重试，并保持加锁方法短小。
- 次要问题：`waitFor` 用 Worker 的 `Date.now()` 算 Timer 延迟（reminder.ts:31），execute 用 `Date.now() + THREE_DAYS` 算下一次的到期时间（reminder.ts:38）；Worker 时钟偏差会让首条提醒偏移。参考答案用 Dex 提供的 `ctx.firstAttemptAt`。rubric 不要求，所以不扣分。
- 做得好但 rubric 没覆盖：start 用完整输入的 hash 作 requestId 并配 `ignoreAlreadyStarted`、`DISALLOW`；Flow 已结束时 controller 回读 `endedBy` 返回；SMS 调用传入 `ctx.cancellationSignal` 加 8 秒超时；状态是有界的标量，适合跑很多个月。
- 一个 RPC 带 reason 参数，替代 rubric 要求的两个 RPC：与 rubric 列出的“一个 Channel 带结束原因”属同类替代，且两种原因对药剂师可区分，判通过。
- 可避免上述问题的 skills 指引：`core/attribute.md`“An RPC that needs a held lock fails at once ... Retry it with bounded backoff”和“holder can be a Step in retry backoff”；`typescript/primitives.md`“derive ... never from Date.now()”（以及 SOURCES 中 `firstAttemptAt` 的用法）。

rubric_passed/rubric_total = 9/9
