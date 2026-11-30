# C9-refill-reminders / 1747b36b 评分说明

- 总体质量高：一个 Prescription 一个 Flow，`ScheduleFirstReminder` 在 Execute 里解析时间，`AwaitReminder` 用 `AnyOf(endSignal.forOne(), Timer)` 等待并在与 RPC 共享的 `endedBy.lock()` 下决定是否发送，`SendReminder` 在不持锁的 Step 里调用 SMS gateway，符合 rubric 第 2 项的设计 (2)。
- 第 2 项：Execute 不显式检查 Timer，而是在锁下读 `ended-by`；因为 RPC 同一 commit 里写 Attribute 并 publish，锁保证 RPC 提交后不会再决定发送，保证等价，判通过。
- SMS reference `rx-<prescriptionId>-reminder-<n>` 稳定；services log 里 `timeout_after_apply` 后的重试被 gateway 去重，`applied_more_than_once` 为空。
- 最严重的 Dex 规则问题（不扣分）：WaitFor 用 Worker 的 `Date.now()` 计算 Timer 延迟，无法读时间路径在 Execute 里用 `Date.now()` 作 anchor；skill 建议用 Dex 提供的 `context.firstAttemptAt` 或 Flow 开始时间，避免 Worker 时钟偏差，且每次重试读数不同。
- reference 只由 prescriptionId 和序号组成，没带 Run ID；controller 未显式设置 ID reuse policy，若同一 prescriptionId 的 Flow ID 关闭后被复用，gateway 会把新一轮提醒当重复丢弃。skill「IDs across repeats」要求 Flow ID 可复用时加入 Run ID，或用 DISALLOW reuse。
- rubric 未覆盖的优点：后续提醒按 anchor + n*3d 计算，不随发送延迟漂移；`SendReminder` 有 6 小时重试上限并 `proceedTo(SkipReminder)` 计数跳过，长期运行不会卡死；controller 对 `RpcLockConflictError` 做退避重试，符合「RPC 不等锁、调用方重试」规则。
- rubric 未覆盖的小问题：无法读时间路径的 Timer 最短 1 秒（不算真正「立即」但可接受）；`getState` 用 `describeFlow` 的 status 字符串包含 "running" 判断，比较脆弱。
- 时间解析：DST 跳过的本地时间被前移而不是判为无法读，属合理假设并写在 README 里。

9/9
