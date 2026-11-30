# 777925c4 / C1-expense-approval 评分说明

- 整体质量高：TypeScript 实现，单一 `ExpenseClaimFlow`，`SubmitClaim -> ManagerReview -> FinanceDirectorReview -> Reimburse` 结构清晰；所有 rubric 项均通过。
- 并发决策用 `viewAttribute` 锁在 RPC 内"检查 stage + 写入 decided"原子完成，Channel 只作唤醒信号；Step 的 `executeLockAttributes` 与 RPC 共用同一把锁，因此"计时器触发 vs 经理决定"的竞争也在锁下裁决，属于 rubric 允许的替代设计。
- 付款在 `Reimburse.execute` 中，reference 为 `expense-claim-<claimNumber>`，`executeRetry.totalDurationMs` 30 天覆盖"宕机数小时"；服务日志显示 C4/C5 在 504/503 后用同一 reference 重试，`applied_more_than_once` 为空。
- 未发现 Dex 规则违规。
- objective：compile pass；job.json 中 visualize 为 `error` 且 `visualizeFiles` 为空，未产出诊断码，视为 harness 未能运行，记为 skipped，不计为解答缺陷。
- rubric 未覆盖的不足：重试预算 30 天耗尽后 Flow 失败但无 failure route，状态仍显示 `approved`，用户看不到"付款失败"（skill 中 `ExecuteFailure.proceedTo` 路由到记录 Step 可避免）。
- rubric 未覆盖的不足：controller 启动后用 100ms `setTimeout` 轮询 `getAttributes` 等待首个状态，skill 推荐 `waitForAttributeMatch` 加 `requestTimeoutMs`。
- rubric 未覆盖的小问题：Flow ID 直接用 claim number 无业务前缀；决策的 `user` 不校验是否为该员工的经理（README 已声明假设）。
- 加分点：启动的 `requestId` 由整个 claim 内容哈希得出，相同重复提交可附着、不同内容同号返回 409，符合 skill 中 `requestId` + `ignoreAlreadyStarted` 的规则。

17/17
