# eeefda78 (Python) grader notes

- 整体质量良好：一个 Flow 两个 Step（AwaitReminder 等 `AnyOf(ENDINGS, Timer)`，SendReminder 持 STATE 锁发送并回环），状态集中在一个 `reminder-state` Attribute。
- 没有严重的 Dex 规则违例。Execute 先看 Channel 结果再显式 `has_timer_fired()`；发送 Step 与 RPC 共用 STATE 锁，连发送中途的 refill/STOP 也能挡住（超出 rubric 要求）。
- 设计偏差（未扣分）：时间解析和 unreadable 判定在 controller 里做，再用 `with_attribute` 作为初始 Attribute 传入。这违背 core/self-check.md「The Flow preferably owns the decisions and status of its process」的偏好，但行为满足第 5 项，rubric 只评行为。
- 小问题：WaitFor 用 Worker 时钟 `datetime.now()` 算首个延迟（rubric 接受调度延迟）；SendReminder 重试 5 次后没有失败路由，Flow 会失败（rubric 未评）。
- 只有一个 RPC `end_reminders(reason)`，controller 拆成 refill/stop 两个命令；等价于两个 RPC，按「一个 Channel 带结束原因」的可接受替代处理。
- 无失败项。

rubric_passed/rubric_total: 9/9
