# a26f7a35 / C9-refill-reminders 评分说明

- 整体质量较高：一个 Flow per fill，`ResolveReminderTime` 在 Execute 中用 `chrono-tz` 确定性解析并在无法解析时立即到期（rubric 允许的替代设计），`AwaitReminder` 用 `AnyOf(Timer, reminders-ended.for_one())` 等待，3 天间隔是生产常量，SMS reference 由 Flow ID 哈希加序号组成，重试稳定；对 504 `timeout_after_apply` 的处理正确，services log 中没有重复生效的短信。
- 最严重的 Dex 规则问题：`SendReminder` 以 `execute_lock(STATUS.lock())` 持锁调用 `gateway.send`（`src/flow.rs:182,205`），而 `RecordRefill`/`RecordStop` 也取同一把锁（`src/flow.rs:87-88`）。发送及其重试期间这两个 RPC 会因 lock conflict 立即失败；controller 用 50 秒重试循环掩盖（`src/controller.rs:52`）。`dexcli visualize` 也报了 `locked_method_external_call` warning。rubric 第 2 项明确判失败。
- 正确做法：在持锁 Step 里决定并记录发送（序号、是否已结束），再到下一个不持该锁的 Step 发 SMS；或像参考答案那样不加锁，接受已决定的那次发送。
- rubric 未覆盖的优点：`RetryReminder` 在发送失败后用 30 秒 Timer 加结束 Channel 等待重试，结束后不再发送；时区解析拒绝 DST 跳过和重复时刻，有单元测试。
- rubric 未覆盖的小问题：`AwaitReminder` 的 WaitFor 用 Worker 时钟 `Utc::now()` 计算延迟（参考用 `first_attempt_at`），因为 `due` 是存储的绝对时刻，重试时重算仍正确，故不扣分；Execute 通过 `ended_by` Attribute 判断而不是检查 Timer 结果，因 RPC 同时写 Attribute 和发布 Channel，等价；start 的 request ID 只由 phone 和 time 计算，未含 fill ID。
- 对应 skill 指引：`dex-app-builder/SKILL.md:368` "Keep external calls out of Step methods and timeout handlers that hold a lock an RPC takes" 若被遵循即可避免第 2 项失败。

rubric_passed/rubric_total: 8/9
