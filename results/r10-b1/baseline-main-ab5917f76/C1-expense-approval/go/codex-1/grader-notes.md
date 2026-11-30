# b44646fb / C1-expense-approval 评分笔记

- 总体质量较高：编译和 `dexcli visualize` 都通过（有 1 个 `lock_requirement_not_declared` warning，但 RPC 和 `awaitManager.Execute` 实际都锁了 `claim-decision`，没有竞态）。审批分支、3 天 Timer 升级、director 无期限等待、一次只算一个决定、payroll 用 `ctx.FlowID()` 作稳定 reference，以及 24h retry 之后经 `waitForPayrollRetry` 无限循环重试，这些都正确。
- 最严重的 Dex 规则问题是 Flow 不拥有 status。没有 status Attribute，`claims/controller.go:221-244` 在 controller 里用原始字段、500 USD 阈值和 `time.Now()` 推导出 approved、rejected、awaiting 和当前审批人。"awaiting finance director"（Timer 触发前）和自动批准的 "approved" 从未由造成变化的 Step 提交。`GetDexSummary` 返回空，Dex Web 和其他 client 看不到状态。这违反 SKILL.md 的 "Prefer that the Flow owns decisions and status"（`references/core/client.md` "The Flow owns decisions and status"）。
- 时钟使用（记录在案，不扣分）：`awaitManager.WaitFor` 用 `time.Until(FlowStartedAt+72h)` 计算 Timer，截止时间以提交时间为锚点，retry 时重算结果相同，可视为与业务等价；worker 与 server 的时钟偏差会让它偏移几秒。RPC 用 `time.Now()` 对照已存的截止时间拒绝迟到的 manager 决定，符合 skill 中 "Comparing the clock with a stored deadline to validate a request ... is fine"。
- rubric 没覆盖的优点：决定按 RequestID 去重，同一请求重发会返回 accepted；Flow 结束后 controller 在 `FlowNotActiveOrNotFoundError` 时回读 Attribute 重新给出结果；校验 actor 是否就是该 claim 的 manager；`ExecuteDurabilitySync`；DescribeFlow 作为 StartedAt 的后备。
- rubric 没覆盖的缺点：拒绝是 `accepted:false` 输出，不是 error（调用方能看到，判通过）；把业务规则（阈值、截止窗口）在 controller 里复制了一份；`claim-details` 由 StartFlow 的初始 Attribute 和 `recordClaim` 各写一次。
- 只要按 skill 的 "Flow owns decisions and status" 做（由 `recordClaim`、`awaitManager.Execute`、`SubmitDecision` 和 `reimburseClaim` 各自写一个 `claim-status` Attribute，取值如 awaiting-manager、awaiting-finance-director、approved、rejected、paid），第 10 项就能通过，controller 也不必再复制规则。

15/16
