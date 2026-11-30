# C9-refill-reminders / 2e6d533e 评分说明

- 总体：Rust 方案结构清晰。`RefillReminderFlow` 由 `PlanSchedule` 和 `Remind`（自循环）以及 `SkipFailedReminder` 组成；`EndReminders` RPC 在同一个 commit 里写 `ended-by` 并 publish `ENDING`，`Remind.execute` 先检查 `ended-by` 再发送，Timer 胜出后到达的结束也不会再发。SMS 在 Execute 中调用，reference 为 `flow_id-run_id-reminder-k`，services log 显示 timeout_after_apply 之后的重试被网关按 duplicate 丢弃，没有重复发送。
- 最严重的 Dex 规则问题：`plan_next` helper 返回 `StepDecision`（flow.rs:87-91，在 flow.rs:233、255 被调用），`dexcli visualize` 报 `hidden_dex_decision`（flow.rs:252），所以 objective visualize 失败。rubric 没有覆盖这一点。
- 次要问题：Timer delay 和 `next_k` 用 Worker 时钟（`Utc::now()`），没有用 Dex 提供的 `first_attempt_at()`；在可接受的误差内，但不同 Worker 之间的时钟偏差会影响首次提醒时间。unreadable 标志是 `schedule-note` 字符串前缀，不是独立的布尔 Attribute，由 controller 推导，可以接受，但不如独立 Attribute 清晰。
- rubric 未覆盖（正面）：Timer 胜出与 RPC 之间的竞态也被 `ended-by` 检查挡住，比参考答案更严格；RPC 用 Attribute lock 保证“先到的结束原因为准”，且没有 Step 持有该锁，RPC 不会和发送冲突；网关 4xx 和重试预算耗尽后进入 `SkipFailedReminder` 并继续计划。
- rubric 未覆盖（负面）：重试预算耗尽时，如果网关其实已经发出（timeout_after_apply），会被计为 `reminders-failed`，而不是计入已发送数；Worker 长时间不可用时 `next_k` 会跳过错过的提醒（README 写明了这一取舍）。
- 可避免失败的 skill 指导：`dex-app-builder/references/fdg-authoring.md` 中 `hidden_dex_decision` 一行（"Return Dex decisions directly from Step methods. Helpers may compute input or record state."）；`dex-app-builder/SKILL.md` 中 "IDs across repeats" 表和 `first_attempt_at()` 的说明（references/rust/primitives.md:439）。

9/9
