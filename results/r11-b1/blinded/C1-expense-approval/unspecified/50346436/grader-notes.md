# 50346436 / C1-expense-approval 评分笔记

- 整体质量高：TypeScript，compile 和 visualize 均通过；Flow 结构清晰，金额分支、3 天 Timer 升级、无期限的财务总监等待、统一的 PayClaim 都正确。
- 并发决策用 `decision-window` Attribute 加锁的 transactional RPC 实现，检查和"关闭窗口"在同一次提交中完成，败者收到 `RpcLockConflictError`（controller 重试）或 `accepted:false` 和原因，满足"必须告知"。
- 亮点（rubric 未覆盖）：Timer 触发与经理决策同时到达的竞态处理得当，Execute 先查 `hasTimerFired`，再在锁内看窗口；已被接受的经理决策由 `ApplyLateManagerDecision` 消费（AnyOf 消费不贪婪，消息仍在 Channel），符合 skill「Ranked events」中"不从窗口状态推断 Timer"的规则。
- 亮点：支付重试 3 天加 `ExecuteFailure.proceedTo(PaymentStalled)`，再由人工 RPC 重试同一 reference；启动用稳定 `requestId` + `ignoreAlreadyStarted` + `DISALLOW`，与 skill 的 StartFlow 范例一致。
- 未发现 Dex 规则违规。
- 小问题（不扣分）：拒绝以 RPC 输出 `accepted:false` 返回，不是错误，但 controller 原样返回给调用方，调用方能看到；决策 RPC 未传 `requestId` 时每次调用用新的 `randomUUID`，客户端重试一个已成功的决策会收到"已决定"而不是原结果（调用方可传 requestId 避免）。
- 小问题：财务总监身份只在 controller 校验，Flow RPC 本身不校验 actor；`EvaluateClaim` 也加了窗口锁和短重试，纯计算 Step 无害。
- rubric 遗漏：没有检查 Timer 与经理决策同时发生时的竞态，以及支付耗尽重试后的人工恢复路径；本解答两点都做对了。
- 无失败项，无需对应 skill 指引。

rubric_passed/rubric_total: 17/17
