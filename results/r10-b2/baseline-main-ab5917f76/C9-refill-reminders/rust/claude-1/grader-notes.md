# C9-refill-reminders / d32e4801 评分笔记

- 总体质量高：一个 `RefillReminderFlow` 每张处方，`PlanFirstReminder` 在 Execute 里解析时间（不可读则 `schedule.outcome = "unreadable"` 并立即发送），`AwaitReminder` 用 `AnyOf(ENDED_SIGNAL, Timer)` 等待，Execute 在与 RPC 共享的 `ended-by` 锁下只做决定，`DeliverReminder` 在无锁 Step 里发 SMS，符合 skills `attribute.md` 第 48、51 行"锁下决定、下一步无锁调用外部系统"的写法。
- 最严重的 Dex 规则问题：无实质违规。WaitFor 用 Worker 时钟 `SystemTime::now()` 计算 Timer delay（`src/flow.rs:227`），skills 允许"读时间来计算调度"，且 delay 指向绝对到期时刻，重试时目标不变；参考答案用 `first_attempt_at`，更贴近"由 Dex 提供时间"。
- 小问题（rubric 未覆盖）：
  - `src/schedule.rs:35` 额外把"超过 5 年"的时间视为 unreadable，这是请求里没有的业务规则；chrono 接受一位数字段和秒（不计分）。
  - `DeliverReminder` 设了 `heartbeat_timeout(60s)` 但从不 heartbeat；因 method timeout 为 30s 实际无害。
  - controller 的 `send_next_reminder_now`（`src/controller.rs:99`）按 `reminders_sent + delivery_failures + 1` 推算 execution number，遇到 `AwaitReminder` 的"再等一次"分支会错位；仅测试/运维用。
  - 启动未设置 Flow ID reuse 策略（参考用 `DISALLOW`），request ID 含全部字段；可接受。
  - `RecordDeliveryFailure` 在永久拒绝或重试耗尽后继续排期，保证不卡住，设计合理但超出 rubric。
- rubric 漏掉的好点：SMS 超时与永久拒绝分开处理、结束原因"先到者胜"且重复调用返回原始原因、关闭后 RPC 回退读取 Attribute。
- 若严格遵循 skills 中 `first_attempt_at()`（`rust/primitives.md:437`）的建议，可避免依赖 Worker 时钟。
- 9/9
