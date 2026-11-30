# f5fbfe5e / C1-expense-approval 评分笔记

- 整体质量高：编译与 `dexcli visualize` 均通过；Flow 结构清晰（ReviewClaim -> AwaitManagerDecision(AnyOf Channel + 3 天 Timer) -> AwaitDirectorDecision(无 Timer) -> RecordDecision -> ReimburseClaim）。
- 并发决定：`submitDecision` 用 `decision-stage` 锁做 reply window（open -> closed），在同一次锁定提交中 publish 并关窗，符合 skill 的 "reply window" 定义 (a)；后到者得到 `accepted=false` 与原因。
- 亮点：Timer 与经理决定同刻的边界处理正确——RPC 已关窗（manager-closed）时，Timer 分支转 `TakeManagerDecision` 消费已接受的消息，依赖 "非贪婪消费，只有获胜分支消费" 的规则，避免丢失已告知成功的决定。
- 亮点：支付 Step 用基于 claim number 的稳定 reference；6 小时重试后经 `PayrollUnavailable` + 1 小时 Timer 循环重试，覆盖长时间宕机且 `payroll-note` 让用户可见。
- 亮点：`startFlow` 用内容指纹作为 requestId 配合 `ignoreAlreadyStarted`，同号同内容重试幂等，同号不同内容返回 `claim-number-in-use`，与 SDK 文档语义一致。
- 最严重的 Dex 规则问题：无。
- 小瑕疵（rubric 未覆盖）：拒绝以 `accepted=false` 结构化结果而非错误返回，语义上仍满足 "被告知"；finance director 身份不校验（任何声称 finance-director 的调用者都被接受），经理有 `managerId` 校验，两者不对称；claim 状态在 RPC 接受决定后到 RecordDecision 提交前短暂仍显示 pending-*。
- 若要改进：可为总监决定增加与经理对称的身份校验（rubric 未要求，不扣分）。

16/16
