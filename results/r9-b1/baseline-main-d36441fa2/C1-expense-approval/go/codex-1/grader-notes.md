# ba15e91f / C1-expense-approval 评分笔记

- 整体质量高：一个 `ExpenseClaimFlow`，金额阈值分支、`AwaitManager` 用 `AnyOf(Channel, Timer)` 竞争、`AwaitDirector` 无 Timer、`Decide` RPC 加锁 `claimState` 做 check-and-set 并 publish，支付在 `ReimburseClaim.Execute` 中用 `ctx.FlowID()` 作 reference，24h 重试后经 `WaitForPayroll` 循环，`RecordPayment` 写入支付号。compile 和 visualize 均通过。
- 最严重的 Dex 规则偏差：`AwaitManager.WaitFor`（claims/expense.go:285）用 `time.Until(deadline)` 从存储的时间戳重新推导剩余时间，违反 SKILL.md "Never re-derive the remaining time from a stored timestamp"；应直接返回 `Timer(ManagerWindow)`。另外截止判断有两个来源：Server Timer 和 RPC/controller 里的 `State.At(time.Now())` 墙钟比较（README 也承认依赖同步时钟）。因为 Execute 在锁下尊重已提交的决定，结果仍只计一个决定，故不扣分。
- 拒绝通过 `DecisionResult{Accepted:false, Reason}` 返回而不是 RPC error；controller 原样返回并让 CLI 退出码为 3，调用方能看到，判通过。
- 锁冲突时 controller 以退避重试直到 30s 上下文超时，之后读到已记录的决定并告知失败，符合"必须告知"。
- 额外的好设计（rubric 未覆盖）：决定带 ID 支持幂等重放；Start 使用请求哈希做 RequestID，相同提交复用 run、不同内容同号报错；金额用整数美分；actor 与角色绑定校验；附带支付超时后重试的集成测试。
- 可改进（rubric 未覆盖）：`AwaitManager` 的 Execute 错误路径（既无 Timer 也无决定）只有 1 分钟重试且无失败路由；`GetDexSummary` 返回空 map。
- 若遵循 skill 中 "Deadlines that trigger work are durable Timers ... a fresh Timer is less code and skippable in tests" 以及 "Close a reply window with an Attribute lock" 模式，可去掉墙钟推导和双重截止来源。
- 16/16
