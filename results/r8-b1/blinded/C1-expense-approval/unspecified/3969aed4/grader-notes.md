# 3969aed4 / C1-expense-approval 评分说明

- 整体质量高：TypeScript 实现，compile 和 `dexcli visualize` 都通过；Flow 结构清晰（AssessClaim -> AwaitManagerDecision(AnyOf Channel+Timer) -> AwaitRecordedDecision -> ReimburseClaim/ResumePayroll），所有业务规则都有对应实现。
- 并发与角色：`submitDecision` 是 transactional RPC，锁 `claimReview`，按 Attribute 中的状态判断当前负责角色，原子地写入决定并 publish；输家收到 `accepted:false / already_decided`，CLI 以 exit code 2 呈现。还用 `requestId` 让同一请求的重试幂等，超出 rubric 要求。
- 截止时间：deadline 从 `context.flowStartedAt` + 72h 计算，Worker 迟到时 Timer 立即触发；AnyOf 不贪婪消费，timer 赢后已排队的 manager 决定由 AwaitRecordedDecision 消费，注释说明了这一点，符合 skill 语义。
- 支付：Step Execute 中调用，reference = Flow ID（来自 claim number，`IdReusePolicy.DISALLOW` 保证不复用）；24h 重试后经 ResumePayroll 循环，能覆盖长时间宕机且不会误标已付。
- Controller：`startFlow` 用稳定 requestId + `ignoreAlreadyStarted`（已核对 SDK 1.45.16 文档：只在 requestId 匹配时返回已有 run），重复不同内容映射为 `claim_number_taken`；RPC 的 lock conflict 有界重试后读 Attribute 对账，没有吞掉拒绝。
- 最严重的 Dex 规则问题：无。`waitFor` 和 RPC 用 `Date.now()` 计算 Timer 剩余时长、校验迟到决定，skill（dex-app-builder SKILL.md「Deadlines that trigger work are durable Timers」）明确允许。
- 小瑕疵（rubric 未覆盖）：`AwaitManagerDecision` 的 `executeRetry` 只有 3 次 / 20s 且无失败路由（只在不可能状态下才会触发）；`ReimburseClaim` 设了 `heartbeatTimeoutMs` 却从不 heartbeat（比 method timeout 长，影响不大）；3 天时长是常量，测试无法覆盖配置（rubric 未要求）；"paid" 状态由 controller 从 `paymentNumber` 推导，而非 Attribute 中的独立状态值。
- rubric 漏掉的加分项：决定请求的幂等重试、`InitialAttribute` 预置 claim 详情、actorId 与 manager/director 身份校验、读取权限（`canView`）。
- 无失败项，因此不需要指向避免失败的 skill 指引。

rubric_passed/rubric_total: 17/17
