# cfb1ace4 / C1-expense-approval 评分笔记

- 总体质量高：编译和 `dexcli visualize` 都通过；Flow、RPC、controller 结构清楚，业务规则全部落到 Dex 机制上。
- 决策并发：`SubmitDecision` 是 transactional RPC，锁 `claim-status`，在同一 commit 内检查 pending、写 approved/rejected 和 `ClaimDecision`、publish 到 `decision-messages`。输家拿到 `Accepted=false`（`already_decided`），controller 映射成 HTTP 409。输家收到的是 RPC output 里的拒绝，不是 RPC error；它对调用方可见，按 rubric 第 5 项的"second caller fails"判通过。
- 截止时间竞态处理正确：`awaitManagerDecision` 的 Execute 和 RPC 共用 `claim-status` 锁；Timer 胜出时先看 `DecisionMessages.Size(ctx)`，已提交的经理决定交给 `takeAdmittedDecision`，否则在锁内升级。这和 skill 中"Timer 胜出时按 Execute 首个快照重检 Channel"的说法一致（AnyOf 只消费选中的 Channel）。
- 付款：reference 为 `expense-claim-<claimNumber>`，7 天重试预算 + `pausePayrollRetry` 每小时循环，从不放弃已批准的 claim，也不吞错。
- 最严重的 Dex 规则问题：无。
- 小问题（rubric 未覆盖）：`awaitManagerDecision` 的 `ExecuteRetry`（5 次 / 1 分钟）没有 failure route，Execute 内部异常会让 Flow 失败，但它不做外部调用，风险很低。director 不校验 actorId（README 已说明是假设）。`SkipManagerDeadline` 只是测试辅助，`StepExecutionID` 只填 StepType，取决于 SDK 是否接受。
- rubric 没覆盖的优点：经理身份校验（`not_the_employees_manager`）；StartFlow 用内容 hash 做 RequestID，可以区分同一 claim 重复提交和号码冲突；Flow 关闭后仍可读状态。
- 本次没有失败项，不需要补充 skill 指引。

rubric_passed/rubric_total: 16/16
