# C4-budget-revision / 0ade18a8 评分笔记

- 整体质量高：编译和 `dexcli visualize` 都通过；`BudgetRoundFlow` 用 `DefineJoin` + `Fork` 做并行审批分支，用单一 `DraftToken` Channel 实现 critical section，open/compute/save 三个 Step 各自 `MaximumAttempts: 2`，每个 section Step 都有 `ProceedToOnExecuteFailure` 到 `releaseDraftSection`。
- 没有发现严重的 Dex 规则违规。WaitFor 都是纯条件，没有外部调用，token 只在 section 出口归还，也没有 cancel 设计。
- 与 rubric 机制不同但等价的地方：obsolete 时 `computeRevision` 不在同一个 Execute 里发布 token，而是 `GoTo releaseDraftSection`，由它记 withdrawn、归还 token、`EndBranch`。save 被跳过，token 必定归还，保证相同，所以判通过。
- 与参考答案不同：join 用 `ForAllBranches` 而不是 Channel `ForN`；开始时间在拿到 token 的 `awaitTurn` Execute 里记，比参考答案在 compute 记更贴近“开始应用”的含义。
- rubric 没覆盖的优点：open/save 传了基于 FlowID+index 的 idempotency key；审批失败走 `reportCheckFailure`，保证每个分支恰好报告一次，join 不会卡住；controller 带 `RequestID` 和 `AlreadyStarted.IgnoreError`，并检查各段时间不重叠。
- rubric 没覆盖的小问题：额外加了 `rejected` 结果和 `RejectApproval` 标志（prompt 没要求，但 README 写明了这个假设）；审批 Step 的 2 次重试上限是自己定的；`awaitTurn` 没设 ExecuteRetry（它的 Execute 不会失败，影响不大）。
- 没有失败项，所以不需要对应的 skill 指引。
14/14
