# 6102f7ab / C1-expense-approval 评分说明

- 总体质量高：一个 claim 一个 `ExpenseClaimFlow`，Flow ID 由 claim number 派生；金额分支、3 天 Timer 升级、财务总监无期限等待、统一的 `payClaim` 都正确，compile 和 visualize 都通过。
- 并发设计正确：`SubmitDecision` 锁 `claim-status` 且 `IsTransactional`，检查状态、写决定、发 Channel 一次提交；`awaitManagerDecision` 的 Execute 用同一把锁。Timer 和决定同时就绪时，`AnyOf` 选 Timer、不消费 Channel 消息，由 `takeLateDecision` 接住这条决定，没有丢失或卡住。
- 付款：reference 用 `ctx.FlowID()`；6 小时重试用完后转 `waitBeforePayrollRetry`，等 30 分钟再试，能覆盖服务停机数小时，错误不被吞。
- 输掉竞争的人收到 `accepted=false`（RPC 输出，不是 error），controller 转成 HTTP 409 并附原因。按 item 4/5 的"refused, caller sees"读法判通过，但更严格的读法会要求 RPC 返回 error。
- 最严重的 Dex 规则问题：没有违规；小问题是 visualize 的 3 条 `lock_requirement_not_declared` warning（`claim-status`、`decision-record`、`pending-decider` 没有声明 `dex.WritesRequireAttributeLock`）。读代码看，无锁写入的 Step 都在 RPC 会拒绝的状态下运行，不构成竞态。
- `awaitManagerDecision` 的 `ExecuteRetry` 只有 5 次、1 分钟，也没有失败路由；异常时 Flow 会失败。rubric 没覆盖这一点。
- rubric 没覆盖、做得好的地方：StartFlow 的 RequestID 由完整提交内容派生，同号不同内容判冲突；`IDReuseDisallow` 防止关闭后重复付款；Timer 带 `WithConditionID`，方便测试跳过。
- 相关 skill 指引：给 Attribute 写入声明锁要求（visualize warning 提示）就能消除 warning；"Key each external effect by an ID that is stable across attempts" 已遵守。
- rubric_passed/rubric_total = 16/16
