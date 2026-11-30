# 2b3a583c / C1-expense-approval 评分说明

- 总体质量高：TypeScript 实现，compile 和 `dexcli visualize` 都通过；Flow 结构清晰（RecordClaim -> AwaitManagerDecision -> AwaitFinanceDirectorDecision -> RouteDecision -> ReimburseClaim），controller 用 `startFlow` / `invokeRPC` / `getAttributes`。
- 并发与升级处理严谨：`decideClaim` 为 transactional，并和升级 Execute 共用 `phase` Attribute lock（"close the reply window with an Attribute lock"）；Timer 赢后用 `managerDecisions.size()` 发现截止前已接受的经理决定，交给 `TakeLateManagerDecision` 消费，避免"已告知接受却不算数"。
- 付款：reference 用 `context.flowId`，短 retry 后经 `ExecuteFailure.proceedTo(PausePayment)` 和 10 分钟 durable Timer 无限循环重试，可覆盖几小时宕机。
- 未发现 Dex 规则违规。
- 与 rubric 字面的差异：被拒的决定返回 `{accepted:false, reason}` 结果而不是抛错误；调用方能明确看到拒绝，满足"must be told"，按"不同机制、同等保证"判通过。
- rubric 没覆盖的优点：`startFlow` 用 claim 内容哈希做 requestId 加 `ignoreAlreadyStarted`，相同重复提交幂等、内容不同返回 conflict（已核对 `FlowAlreadyStartedOptions` 语义）；经理身份在 RPC 内按 `claim.manager` 校验。
- rubric 没覆盖的小问题：财务总监身份只在 controller 校验，RPC 只看 role；controller 对 lock conflict 重试 5 次后返回 `busy`（仍算告知，但调用方需要再试）；付款无限重试没有告警或人工介入出口；`RecordClaim` 和等待 Step 的 Execute retry 只有 30 秒，耗尽后 Flow 会失败（纯 Attribute 写入，风险低）。
- 没有失败项，无需额外 skill 指引。

rubric_passed/rubric_total: 17/17
