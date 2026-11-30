# C9-refill-reminders / 590e5534 评分备注

- 整体质量较高：每个处方一个 Flow，首次 Timer 由解析出的时刻计算，之后每次发送后 `go_to(self, sent_at + 3 天)`；用 `AnyOf(Timer, ENDED.for_one())` 并显式检查 `has_any_timer_fired`；SMS reference 由 Flow ID 哈希加提醒序号生成，重试稳定；无法解析的时间走立即发送路径并设 `chosen_time_unreadable`。
- objective：compile pass；job.json 的 visualize 为 fail，但失败全部来自 `.local/cargo/registry` 下的 dex-sdk 源文件，解决方案自身的 `src/reminders.rs` 为 pass（0 error，2 个 `locked_method_external_call` warning）。
- 最严重的 Dex 规则问题：`AwaitAndSendReminder.execute` 在 `execute_lock(STATUS.lock())` 下调用 `self.gateway.send`（src/reminders.rs:160,198），而 `RecordRefill`/`RecordStop` 也拿 `STATUS` 锁（src/reminders.rs:87-88）。发送及其最长 60s 的重试期间，患者的 refill/STOP RPC 会收到 lock conflict；controller 用重试掩盖了这一点（src/controller.rs:53-56）。visualize 的 warning 也直接指出了这一点。
- 若遵循 SKILL.md 的 "No external call under a lock that an RPC takes" 和 `core/attribute.md` 第 48、51 行（在锁内判定并提交，下一个不加锁的 Step 发送），即可避免第 2 项失败。
- rubric 没覆盖的风险：发送 Step 的 `execute_retry` 只给 `total_duration(60s)`（src/reminders.rs:163-166），没有失败路由。SMS 网关故障超过 60s 时整个长期提醒 Flow 会失败，不符合"持续数月"的业务。这一点是假设，未运行验证。
- `ResolveFirstReminder` 也带 `STATUS` 锁，但锁内只做纯解析，第二个 visualize warning 属于误报，不扣分。
- `wait_for` 用 `Utc::now()` 计算剩余时长。skills 允许"读时间来计算 schedule"，所以不扣分。
- 结果：8/9
