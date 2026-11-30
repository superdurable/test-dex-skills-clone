# 5e0b21bd / C1-expense-approval 评分笔记

- 总体质量高：单个 `claimState` Attribute 记录完整状态，`SubmitDecision` 在 Attribute lock 下校验角色、actor、截止时间并一次提交 Approved/Rejected + Channel publish，先到先得；输家拿到 `accepted=false` 和原因（controller 对 `RPCLockConflictError` 退避重试后得到明确拒绝）。
- 付款在 `ReimburseClaim.Execute`，reference 由 claim number 派生；24h 重试预算 + `ProceedToOnExecuteFailure(WaitToRetryPayroll)` 的冷却循环覆盖长时间宕机。
- 无严重 Dex 规则违规。
- 时钟使用（记录，不扣分）：`AwaitManager.WaitFor` 用 `time.Until(deadline)` 计算 Timer，deadline 锚定 `ctx.FlowStartedAt()+72h`，结果等价；RPC 用 Worker 本地 `time.Now()` 与存储的 deadline 比较拒绝迟到的经理决定，skill 明确允许。
- 拒绝以 RPC 输出 `accepted=false` 表达而非 error，CLI 退出码仍为 0；调用方能看到，rubric 接受。
- rubric 未覆盖的风险：`AwaitManager` 的 `ExecuteRetry` 为 `MaximumAttempts: 3, TotalDuration: 30s` 且无失败路由，持续的临时故障会让整个 Flow 失败；`dexcli visualize` 给出 `lock_requirement_not_declared` 警告（`RecordClaim`/`ReimburseClaim` 不加锁写 `claimState`），按当前状态机不会并发写，但未声明 `dex.WritesRequireLock()`。
- RPC 在 `RecordClaim` 尚未写入时可能看到初始 `submitted`，返回 "still being recorded"，行为合理。
- 好的额外点：RPC 带 RequestID 幂等重试（相同 decision 返回 accepted），StartFlow 用输入哈希做 RequestID 区分重复提交与冲突提交。
- 若遵循 skill "Deadlines that trigger work are durable Timers" 与 "Ranked events ... (a) Server commit order"，本解已做到；`AwaitManager` 的短重试预算可按 error-handling 指南补失败路由或用默认重试。

rubric: 16/16
