# 6c196a7d / C4-budget-revision 评分说明

- 整体质量高：`goToMany` 并发审核，唯一的 `sheetTurn` token Channel 加 `AcquireSheet` 的 `forOne` 做 critical section，open/compute/save 三个独立 Step 各自 `maximumAttempts: 2`，并且都有 `ExecuteFailure.proceedTo` 到会释放 token 的 FailApplication-* Step。报告用 `concluded.forN(count)` 汇合，用 `gracefulComplete` 作为输出，同时写进 Attribute。
- 时间预算正确：`CheckApproval` 的 method timeout 和 heartbeat timeout 都是 4h30m，`ComputeFigures` 都是 10 min，`AbortSignal` 传给了 `fetch`。
- Objective：job.json 里 visualize=error，原因是 harness 在 workspace 没有 `node_modules` 的情况下运行（`typescript_analyzer_failed`），不是解答本身的问题。我在 scratchpad 拷贝里 `npm ci` 之后重跑 dexcli v1.48.0 visualize，结果 valid=true，无 diagnostics，没有改动 workspace。
- 最严重的 Dex 规则问题：无。
- 偏离 rubric 字面要求但判通过：obsolete 不是在 compute Step 的同一个 Execute 里释放 token，而是 goTo 到同步的 `WithdrawAdjustment` Step，再在一个 Execute 里记录 withdrawn、释放 token。这个 Step 不调用外部服务，和参考答案的 release Step 保证相同。
- rubric 没覆盖的小问题：`outcomes`、`concluded` 都以 department 为 key（controller 拒绝重复的 department，问题不大）；`FinalizeRound` 遇到缺失的 outcome 会静默跳过这一行；`totalDurationMs` 设了 24h，在只有 2 次尝试的前提下是有界的，属于冗余设置。
- rubric 没覆盖的优点：start 用 `requestId` 加 `ignoreAlreadyStarted`，按 list hash 做幂等；初始 Attribute 通过 `InitialAttribute` 写入；有只读的状态 RPC。
- 没有失败项，所以不需要指出哪条 skill 指引能避免失败。

15/15
