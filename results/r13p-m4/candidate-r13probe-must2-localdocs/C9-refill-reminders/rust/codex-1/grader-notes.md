# 5910f09b / C9-refill-reminders 评分笔记

- 总体质量高：`cargo check` 与 `dexcli visualize` 均通过；三个 Step（`ScheduleFirstReminder`、`SendReminder`、`RecoverReminder`）结构清晰，SMS 调用在 Execute 中，reference 由 Flow ID 的 SHA-256 加提醒序号组成，跨重试稳定；504（timeout_after_apply）后用同一 reference 重放，服务日志里没有重复发送。
- 未发现严重的 Dex 规则违反。RPC 的 `END_REASON` lock 只由 RPC 持有，Step 不持有，SMS 调用不会让 refill/STOP 出现 lock conflict（符合 design 1）。
- Item 2 采用了与参考不同的机制：Execute 不读 Timer 结果，而是先检查 RPC 原子写入的 `END_REASON` Attribute，再看 WaitFor 写入的 Step execution local `is-due`。由于 publish 与 Attribute 写入在同一次 RPC commit 中，“无 END_REASON” 必然意味着 Timer 那条路径，保证与显式检查 Timer 相同，并且能挡住 Timer 触发后才提交的 refill/STOP，所以判 pass。
- Item 5 走的是认可的替代方案：在更早的 Execute 中解析，不可读时把 due 设为 `flow_started_at`，立即发送并设置 `first_time_unreadable`。
- Rubric 没覆盖到的小问题：
  - Timer delay 用 WaitFor 里的 Worker `Utc::now()` 计算，不是 Dex 提供的 `first_attempt_at`，Worker 时钟偏差会直接影响首条提醒时间（rubric 不要求，不扣分）。
  - 下一次 due 取自 Execute 中 gateway 返回后的 Worker 时钟，所以实际间隔是"上次确认发送后 72 小时"，会随发送延迟逐步漂移（README 已说明）。
  - SMS 发送失败后经 `RecoverReminder` 每 30s 无限重试，没有上限，也不告警。
  - workspace 留下了 `.verify/` 运行状态和日志，有些杂乱。
- Rubric 没覆盖到的优点：长 delay 拆成不超过 i32 秒的多段 Timer；RPC 幂等（第一个结束原因生效）；Flow 结束后 controller 回读 Attribute。
- 可改进的 skill 指引：SKILL.md 中 Timer 一节以及 `rust/primitives.md` 里的 `first_attempt_at()`，用 Dex 时间计算 delay 可以避免 Worker 时钟偏差。

rubric_passed/rubric_total: 9/9
