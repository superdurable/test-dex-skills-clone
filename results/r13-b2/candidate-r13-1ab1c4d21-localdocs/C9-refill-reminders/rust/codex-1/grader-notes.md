# a31b706c / C9-refill-reminders 评分笔记

- 总体：Rust 解答结构清晰，compile 和 visualize 都通过；一个 Flow 两个 Step，先在 Execute 中解析时间（unreadable 时立刻发送并设 flag），之后 SendRefillReminder 用 AnyOf(Timer, end-requested.for_one()) 循环，SMS reference 由 Flow ID 和提醒序号派生，`timeout_after_apply` 用同一 reference 重发拿回执，services 日志无重复 apply。
- 最严重的 Dex 规则违反：SendRefillReminder 的 Execute 持有 `END_REASON.lock()`（flow.rs:160），同时调用 `gateway.send`（flow.rs:209），而 RPC `EndReminders` 也取这个锁（flow.rs:92）。发送和重试期间患者 refill 或 STOP 会立刻 `RpcLockConflict`；controller 用 45 秒重试掩盖（controller.rs:147-176）。rubric 第 2 项明确判 fail，visualize 也报了 `locked_method_external_call`。
- 次要问题（rubric 未覆盖）：refill/STOP 后 Execute 返回 `StepDecision::dead_end()`（flow.rs:186），而没有 GracefulComplete，按 skill（core/step.md:85）Flow 会一直保持 running，几个月的处方会留下大量不关闭的 run。
- 次要问题：WaitFor 用 `Utc::now()`（Worker 时钟）计算 Timer 延迟（flow.rs:166），skill 建议用 Dex 提供的 `first_attempt_at` / `flow_started_at`；因为目标瞬间存在输入里，业务上影响很小，第 1 项仍判 pass。
- 好的方面（rubric 未要求）：超过 365 天的 Timer 分段重新 arm（flow.rs:170-192）；网关无响应时用同一 reference 指数退避重发，不增加计数（flow.rs:218-222）；Status 额外给出 next_reminder_at 和 delivery_confirmation_pending。
- 只用一个 RPC 加 reason 参数代替两个 RPC、一个 Channel 带 reason payload，属于等价设计，未扣分。
- 歧义的夏令时回拨时间被当作 unreadable（`.single()`），参考答案取较早瞬间；prompt 未覆盖，未扣分。
- 可避免失败的 skill 指引：dex-app-builder/SKILL.md 的 "Short locked methods"（line 403）和 Locks 一节（line 84、97、106）——RPC 也取的锁只应由不做外部调用的短方法持有；应把发送决定在加锁 Step 中提交，SMS 调用放到下一个不加锁的 Step（rubric 设计 (2)），或直接去掉锁（设计 (1)）。dead_end 问题对应 core/step.md:85 的 DeadEnd 与 GracefulComplete 说明。

8/9
