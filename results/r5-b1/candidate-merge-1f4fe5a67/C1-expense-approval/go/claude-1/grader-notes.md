# 169a5db8 (Go) grader notes

- 整体质量高：ExpenseClaimFlow 结构清晰，ClaimStage 作为共享锁同时被 SubmitClaimDecision 和两个等待 Step 的 Execute 声明，timer 与决策的竞争处理正确（已接受的决策优先，claims/flow.go:254-267）。
- 并发：RPC 在 ClaimStage 锁下检查并写入决策 Attribute，第二个调用者得到 accepted=false + already_decided，控制器返回 409。
- 付款：reimburseClaim 用 expense-claim-<claimNumber> 作为 payroll reference，重试 72h 后进入 recordPaymentFailure + 人工重试 Channel，覆盖"几小时宕机"。
- 测试用 SkipTimer 跳过 3 天 Timer，没有缩短业务时长。
- 最严重的 Dex 规则问题：无。
- rubric 未覆盖的好点：经理身份校验（DeciderID 必须等于 claim.Manager）、提交后 WaitForStepCompletion 保证立即可读、锁冲突有界重试。
- rubric 未覆盖的小问题：拒绝结果通过 RPC output 返回而不是 error（rubric 接受"调用方看得到的拒绝"）。
- 无失败项，无需归因。

16/16
