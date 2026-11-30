# af01267b / C9-refill-reminders 评分笔记

- 整体质量较高：一个 Flow 对应一个处方；两个 Step（`InterpretChosenTime` 解析时间，`SendRefillReminder` 用 `AnyOf(Timer, END_REQUESTED.for_one())` 等待后发送并回到自身）；transactional RPC 原子地写 `ended_by` 并 publish；SMS reference 为 `{flow_id}-{sequence}`，重试稳定；不可读时间立即发送并有 `Unreadable` 标记；compile 和 visualize 都通过。
- 最严重的 Dex 规则违反：`SendRefillReminder.execute` 声明 `execute_lock(REMINDERS.lock())`，又在其中调用外部 SMS（`refill.rs:193-199, 244`），而 `RecordRefill`/`RecordStop` 也拿 `REMINDERS.lock()`（`refill.rs:94,98`）。发送及其最长 30 秒重试期间，refill/STOP RPC 会收到 lock conflict。controller 用 `RpcLockConflict` 重试掩盖了它，但这正是 rubric 第 2 项明确的 fail 情形。
- 遵循 skill 即可避免：`dex-app-builder/SKILL.md` 第 275 行 "No external call under a lock that an RPC takes"、`references/core/attribute.md:48`、`references/core/self-check.md:35`——在加锁 Step 里决定并提交，在下一个无锁 Step 里发送；或者不加锁，接受已决定的那次发送。
- rubric 未覆盖（负面）：`execute_retry` 的 `total_duration(30s)` 用尽后 Step 失败，SMS 网关持续不可用超过 30 秒会让这个可能运行数月的处方 Flow 失败，与"不能失败或卡住"的精神相悖。
- rubric 未覆盖（负面，轻微）：`wait_for` 和 Execute 用 `Utc::now()` 计算剩余时间，skill 允许用于调度，但 30 天分段计时的设计在 Rust SDK 下是否必要未说明来源。
- rubric 未覆盖（正面）：Flow 结束后 `dead_end` 保留终态记录，`IdReusePolicy::Disallow` + request_id 防止重复启动；超长延迟分段为 30 天 Timer；DST 跳过或歧义时间判为不可读；`MissingStopReason` 防御性检查确保不会把"无 Timer"误当成发送。
- 结果：8/9
