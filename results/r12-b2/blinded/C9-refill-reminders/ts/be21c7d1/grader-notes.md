# be21c7d1 / C9-refill-reminders 评分笔记

- 整体质量高：`Schedule` -> `AwaitReminderDue`（与 `endReminders` RPC 共享 `ended-by` 锁做决定）-> 无锁 `SendReminder`（稳定 reference `<flowId>:reminder:<n>`）的循环，正是 skill Reminder 模式里"锁内决定、下一 Step 发送"的变体（rubric 2 的设计 (2)）。
- compile、visualize 均通过；所有 Attribute 和 Channel 都在 schema 里；3 天间隔是常量，测试只用 `skipTimer`。
- 不可读时间走 rubric 认可的替代方案：在 `Schedule.execute` 里解析，以 `context.flowStartedAt` 为锚点立即发第一条并设 `chosen-time-unreadable`，不会失败或卡住。
- 用一个带 REFILLED/STOP_REPLY 参数的 RPC 和一个 Channel 代替两个 RPC/Channel，保证相同，判为通过。
- 没有严重的 Dex 规则违反。
- 小问题 1：`AwaitReminderDue.waitFor` 用 `Date.now()`（Worker 时钟）算 Timer 时长，参考答案用 Dex 提供的 `context.firstAttemptAt`；Worker 时钟偏差会让第一条提醒提前或推后，rubric 未扣分。
- 小问题 2：`status` 有两个写者，违背了作者自己写的"一个事实一个写者"注释：若 RPC 在 `Schedule.execute` 之前提交，`Schedule` 会把 `status` 覆盖回 `ACTIVE`，但 `ended-by` 仍然正确，Flow 也会正确结束。
- 小问题 3：错过的时间点直接跳过（`reminders-skipped`），每 Timer 最长 30 天再重新等待，属合理扩展；`RecordSendFailure` 在重试耗尽后继续下一条，可能把"已发出但超时"算成 failed，但不会重复发送。
- rubric 未覆盖：`status` 的竞态、Worker 时钟用于 Timer 时长、DST 空档时间被平移而不是判为不可读（不计分）。
- 若遵循 typescript/primitives.md 中"用 Context 提供的时间，不用 `Date.now()`"的建议，并让 `status` 只由一个写者负责，即可避免上述小问题。

rubric_passed/rubric_total: 9/9
