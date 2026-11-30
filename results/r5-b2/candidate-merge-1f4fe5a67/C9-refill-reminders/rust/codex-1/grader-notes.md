# 419800c0 (Rust) grader notes

- 整体质量良好且简洁：PrepareReminder 解析时间，AwaitReminder 等 `AnyOf(Timer, WAKE)` 并在 Execute 内持 STATE 锁发送，然后回到自身；两个 RPC 写 `ended_by` 并 publish。
- 没有严重的 Dex 规则违例。Execute 先查 `ended_by`，再显式 `has_any_timer_fired()`；发送与 RPC 共用 STATE 锁，连发送中途的结束事件也能挡住。
- 小问题（rubric 未评）：pin 的是 `dex-sdk = "=1.44.0"`，不是最新的 1.45.8；controller 对 `RpcLockConflict` 不重试，发送中途调用 refill/STOP 会直接报错；歧义的本地时间被判为 unreadable（立即发送），提示词未覆盖；首个延迟用 Worker 时钟 `Utc::now()`（rubric 接受调度延迟）；`StartFlowOptions` 没设 `IdReusePolicy`。
- Rust 数据类型名 `Start`、`State` 过于通用，但 Dex 的 Flow/Step 类型名和 Attribute/Channel 名都是领域名，第 9 项通过。
- 无失败项。

rubric_passed/rubric_total: 9/9
