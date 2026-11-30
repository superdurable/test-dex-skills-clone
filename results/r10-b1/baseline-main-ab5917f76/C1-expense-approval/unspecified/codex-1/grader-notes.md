# c694a690 / C1-expense-approval 评分说明

- 整体质量高：TypeScript 实现，compile 与 `dexcli visualize` 均通过；Flow 为 RecordClaim -> AwaitManager(AnyOf Channel + 72h Timer) -> AwaitFinanceDirector(仅 Channel) -> ReimburseClaim，单一 `claimState` JSON Attribute 承载状态、决定、评论与 `paymentNumber`。
- 并发与 deadline 竞争处理正确：`submitDecision` 为 transactional 且锁 `claimState`，`AwaitManager.execute` 同样锁 `claimState` 且只有短 retry 预算，相当于 skill 的「Close a reply window with an Attribute lock」，Timer 赢时已提交的决定会被尊重，不会被静默忽略。
- 付款：`reference: context.flowId` 稳定；7 天 `totalDurationMs` 加 `ExecuteFailure.proceedTo(ResumePayroll)` 无限续期，覆盖数小时宕机；`heartbeatTimeoutMs` 高于 method timeout。
- 最严重的 Dex 规则问题：无实质违规。值得注意的偏离是 `AwaitManager.execute` 没有调用 `hasTimerFired`，而是用锁内状态推断 Timer 获胜；由于 Channel 只在状态变为已决时发布，该推断成立，按「不同机制、同等保证」判为通过。
- 时钟使用：WaitFor 用 `managerDeadlineMs - Date.now()` 计算 Timer 时长，RPC 和 controller 用 `currentState(Date.now())` 在 deadline 后把经理拒为 wrong-stage、允许总监提前决定；绝对 deadline 来自 `flowStartedAt`，与新 Timer 结果等价（向上取整到秒），属于 skill 允许的「与已存 deadline 比较做校验」。但它依赖 Worker 与 Server 时钟同步（README 已声明），时钟偏差时经理在 Timer 触发后、Execute 前仍可能被接受，与参考设计相同的可接受窗口。
- rubric 未覆盖的好处：decisionId 幂等回执（同 ID 重发取回结果、不同内容报 decision-id-conflict）、actorId 校验、`requestId` 为 claim 内容哈希使相同提交幂等而改动内容返回 409、controller 对 lock conflict 有限退避重试。
- rubric 未覆盖的不足：controller 的读视图用本地时钟派生 awaiting-finance-director，与 Attribute 存储值可能短暂不一致；README 称 deadEnd 后 Flow「stays open and idle」，与 SDK 文档中 deadEnd 后无活跃 Step 即完成的语义可能不符（不计分，controller 已处理 FlowNotActive 回退读取）。
- 若遵循 skill「Deadlines race in one waiting Step: In Execute, check which Condition fired」，Execute 显式检查 `hasTimerFired` 会让意图更清晰，但当前写法不构成失败。

17/17
