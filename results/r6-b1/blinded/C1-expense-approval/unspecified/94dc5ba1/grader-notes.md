# 94dc5ba1 / C1-expense-approval 评分说明

- 总体：TypeScript 实现，正确且紧凑。编译和 `dexcli visualize` 都通过。业务分支、3 天 durable Timer 升级、director 无期限等待、RPC 在 `claim-state` 锁内原子地检查并记录决定、稳定的 payroll reference 都做对了。
- 亮点：`AwaitManager` 和 RPC 共用 `claim-state` 锁。Timer 触发时如果已有被接受的决定，就看 `decisions.size(ctx)>0` 转到 `TakeDecision` 去消费它，不会悄悄丢掉一个已确认的决定。这依赖 SDK 的 anyOf 规则（Timer 先被选中，Channel 不被消费），与 SDK 文档一致。
- 最严重的 Dex 规则问题（不扣分）：`ReimburseClaim`（src/claim.ts:66-77）在 Execute 里对所有错误无限 catch、sleep、重试，不区分暂时错误和确定的业务失败，外面还叠了一年的 executeRetry，而且没有 execute failure route。skill 的 Polling 和 error-handling 指南要求：错误直接返回，让重试策略处理（attempt 数少，总时长 = 最长等待），配一个 failure route，并且“不要叠加无界的重试循环”。
- 次要：`lockOptions` 给 `AwaitManager` 配的是 `maximumAttempts:3/30s`，同样没有 failure route，碰上持续的锁竞争或 Worker 故障时 Flow 会失败。全部状态放在一个 JSON Attribute 里，`ReimburseClaim` 不加锁就读改写（此时状态已经是 approved，RPC 会拒绝，所以没有竞态）。
- 拒绝用的是 RPC 输出 `accepted:false` 而不是抛错，再由 controller 转成 409。调用者能看到，算作 rubric 5 的“可接受的替代方案”。
- rubric 没覆盖的：decisionId 幂等重放、按 actor 身份校验 manager 和 director（比 rubric 更严）、controller 对锁冲突做有界重试，还有 Flow 关闭后按终态核对决定，这些都是加分项。rubric 也没检查 payroll 失败路由和 Execute 内的重试循环反模式。
- 遵循 skill `core/patterns.md` 的 Polling 一节（“The retry policy covers Worker crashes and transient errors… failure route”）和 `core/error-handling.md`（“Do not stack unbounded retry loops”），就能避免上面的支付重试问题。

17/17
