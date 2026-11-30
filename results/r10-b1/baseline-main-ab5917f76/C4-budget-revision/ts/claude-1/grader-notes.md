# fa345fc9 / C4-budget-revision 评分说明

- 总体质量高：设计与参考答案基本一致。OpenRound 用 `Join.fork` 开启每部门一个分支，并只发布一次 `apply-turn` token；`AwaitTurn` 是纯 handoff（`forOne`），OpenDraft / ComputeFigures / SaveSheet 三个独立 Step 各自 `maximumAttempts: 2`，全部用 `ExecuteFailure.proceedTo(ReleaseTurn)` 记 failed 并归还 token。
- obsolete 在 ComputeFigures 的同一个 Execute 里记 withdrawn、归还 token、`endBranch`；用 Join `forAllBranches` 汇总（rubric 允许的替代方案），报告同时作为 completion output 和 `round-report` Attribute。
- controller 用 `startFlow`（Flow ID `budget-revision-<roundId>`，带 requestId 和冲突处理）+ `waitForFlow` + `getAttributes`，没有多余 RPC。compile 和 visualize 都通过，只有一个 `start_input_unresolved` warning（类型放在 types.ts）。
- 最严重的 Dex 规则问题：无。小瑕疵：CheckApproval 的 `heartbeatTimeoutMs` 设成 24h 且不发 heartbeat，等于没有存活检测；compute 调用没有传 idempotency key；失败或 withdrawn 后不丢弃 draft（README 已说明是假设）。
- rubric 没覆盖的好处：check 失败或 check 未通过的路径不持有 token，不会误发布第二个 token；空列表直接完成并写报告；所有退出路径都 `endBranch`，符合 skill「Each branch reports exactly one result on every exit path」。
- rubric 没覆盖的风险：start time 取在 AwaitTurn 的 Execute（拿到 token 时）而不是 compute，语义上就是临界区开始，判通过。
- 没有失败项，因此不需要对应的 skill 指引。

rubric: 14/14
