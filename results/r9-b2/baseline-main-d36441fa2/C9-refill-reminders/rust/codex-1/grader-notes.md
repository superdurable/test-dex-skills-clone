# C9-refill-reminders / a46899f0 评分笔记

- 总体质量：较好。Rust 方案编译和 `dexcli visualize` 都通过；一个 Flow 一个处方，durable Timer 与 `EndRequested` Channel 用 `AnyOf` 竞争，Execute 显式检查 `ended_by` 和 `has_any_timer_fired()`，SMS reference 由 Flow ID 哈希加序号构成，重试时稳定；不可读时间走 Execute 内解析后立即发送的可接受替代设计。
- 最严重的 Dex 规则违反：`SendRefillReminder.execute` 在持有 `execute_lock(STATUS.lock())`（`src/flow.rs:143`）时调用外部 SMS 网关 `self.gateway.send`（`src/flow.rs:192`），而 `EndReminders` RPC 也取同一把锁（`src/flow.rs:69`）。发送及其最长 60s 的重试期间，患者的 refill 或 STOP 都会收到 `RpcLockConflict`；controller 只重试 10s（`src/controller.rs:44`），网关慢时用户操作会直接失败。visualize 已给出 `locked_method_external_call` 警告，README 却把它解释为可接受。第 2 项因此不通过。
- rubric 未覆盖的问题（扣分外）：
  - `execute_retry` 的 `total_duration` 是 60s（`src/flow.rs:149`），网关故障超过一分钟时 Step 重试耗尽，处方的 Flow 会失败，与"可以持续提醒好几个月"不符。
  - WaitFor 用 Worker 时钟 `Utc::now()` 和保存的 `next_due_at` 重新推算剩余时间（`src/flow.rs:157`），而下一次到期时间又依赖网关回执的 mtime（`src/gateway.rs:46-50`、`src/flow.rs:194`）。功能上仍约等于 3 天，但 skill 建议直接用新的 `Timer(3 days)`，并用 Context 提供的时间算首个延时。
  - 优点：RPC 是 transactional，持锁执行，并且只记录第一个结束原因；Flow 关闭后再操作时 controller 回读已存的原因。
- 可避免失败的 skill 指引：`dex-app-builder/SKILL.md` 中 "No external call under a lock that an RPC takes"、`references/core/attribute.md:48` 和 `references/core/self-check.md:35` 都要求持锁的 Step 只做判断并提交，由下一个不持锁的 Step 发 SMS；或者按 `references/core/patterns.md:500` 的 reminder 模式处理，也可以干脆不加锁，接受"已决定的发送可以完成"。
- 结果：8/9
