# e4770749 / C4-budget-revision 评分笔记

- 总体质量较高：compile 和 visualize 都通过。设计没用 token Channel，而是「单条串行消费链」：`StartRound` 用 `GoToMany` 并行起 N 个 `CheckApproval` 和 1 个 `BeginApplication`，审批结果进 `ApprovalResults` 队列，消费链 `ForOne` → open → compute → save → `recordOutcome` 再回到 `BeginApplication`。互斥由「只有一条链」保证，等价于 token，所以按评分规则 2 算通过。
- open、compute、save 三个 Step 各自 `MaximumAttempts: 2`，都配了 `ExecuteFailure` 路由到 `recordApplicationFailure`。save 的输入带 `RevisedCents`，重试时不会重算。obsolete 走 `GoTo(recordOutcome, Withdrawn)`，跳过 save。controller 用 `StartFlow`（幂等 RequestID）、`WaitForFlow` 加 `GetAttributes`，写得规范。
- 最严重的 Dex 规则问题：handoff Step `BeginApplication`（`budget_revision.go:226-259`）没有 `ExecuteFailure` 路由，而它的 Execute 有几条返回 error 的路径（`:237/:240/:250/:256`）。默认重试耗尽后整轮 Flow 失败。还有一个结构性原因：`ProceedToOnExecuteFailure` 用同一个 typed input，这里是 `dex.None`，所以即使加了恢复 Step，也拿不到已消费的审批结果，`Remaining` 也减不到 0。
- rubric 没覆盖、偏负面的点：`BeginApplication` 的 Execute 会读改写整个 `RoundReport`（包括受保护状态 `BalanceCents`），不是纯 handoff。这次是单写者，所以安全，但这和 skill「handoff 不做受保护工作」的要求有出入。另外 `GracefulComplete(nil)` 不带输出，报告只放在 Attribute 里（item 8 接受这种做法）。
- rubric 没覆盖、偏正面的点：考虑了单 Flow 的活跃 Step 上限（`maxAdjustments = 999`）；审批失败也经过队列记录为 failed，并写下失败时间；单写者计数器让 join 正确，没有竞争；README 给了完整的本地运行步骤。
- 能避免失败的 skill 指引：`dex-app-builder/references/core/patterns.md` 的 Critical section 一节（约 `:895-899`）写了「every exit of the section publishes the token back ... an ExecuteFailure route on every Step of the section, including the handoff」。照着做，handoff 就会带上携带审批结果的输入和失败路由。

13/14
