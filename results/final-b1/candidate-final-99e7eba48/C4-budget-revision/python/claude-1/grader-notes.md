# e9c98016 grader notes (Python)

- 整体质量好：Join fork、单 ledger token、纯交接 `EnterLedger`、各阶段独立 2 次重试并路由到 `ReleaseLedgerAfterFailure`，报告既是完成输出也是 Attribute。
- objective compile 记为 fail 是 harness 把 `flow.py` 当顶层模块导入，相对导入 `from . import fakes` 失败所致。我用 dex-python-sdk 1.45.17 验证 `import budget_round.flow, budget_round.controller` 与 `Registry([BudgetRevisionRoundFlow()])` 均成功；不是代码问题。
- item 5 用替代机制通过：obsolete 时 Compute 先 `go_to(WithdrawObsoleteAdjustment)`，由这个只做记录和归还 token 的 Step 退出，而不是 patterns.md 伪代码里"在 Edit.execute 里直接 publish + deadEnd"。保证相同，但多一次 Step 跳转，token 多持有一个 Step。
- item 4 判定依据：`WithdrawObsoleteAdjustment` 和 reference 的 `ReleaseBudgetToken` 一样是只做 Dex 写入的出口 Step，SDK 默认重试（attempt 不限、4 小时预算）耗尽时 Flow 失败、所有分支结束，不会把 token 卡住。
- 弱点（rubric 未扣分）：controller 默认 Flow ID 是 `uuid4`，`main()` 从不传 round_id，注释说 request_id 让重试幂等，但随机 ID 起不到去重作用。error-handling.md "Derive the Flow ID from the logical operation or resource" 已写明。
- 没有发现 Dex 规则违规。无失败项。

rubric_passed/rubric_total: 14/14
