# C19 b775b28a 评分笔记

- 总体质量高：选用顶层 `GradingFlow`（Flow ID `grading-<gradingNumber>`）+ 单个 `DispatchSheets` 调度器的等价设计，`sessionState` 一把锁同时串行化 RPC 准入、派发和收尾，`forceCompleteIfChannelsEmpty`（两个 waiting Channel，fallback 回到调度器）保证收尾瞬间到达的 sheet 不丢。compile 和 visualize 都通过。
- 子 Flow 处理贴合 skill 的 "Child jobs with their own identity"：稳定 Flow ID + Request ID、`FlowAlreadyStartedError` 后按存储的业务身份认领、不匹配记为 `rejected`（不算 ended/failed）、`executeFailure` 转 `RecoverGradingStart` 对账，所有路径都恰好发一条 `finishedGrades` 结果。
- 核实过两处潜在风险均不成立：`readOdd` 未设置时 TS SDK 对 bool 返回 `false`（`invocation-context.js` `defaultValue`），条带 FIFO 的位置公式成立；`getGradingDetails` 是无锁只读 RPC，已关闭的 retained run 也能读（`core/rpc.md` Execution modes）。
- 未发现严重的 Dex 规则违规。
- rubric 没覆盖的问题：`ObserveGrading` 用 Timer 轮询，间隔上限 5 秒（`session-flow.ts:264`），一份 sheet 最长评一小时，每份最多会轮询约 720 次，2,000 份的 session 的 history 会很大。按 skill 的变体让子 Flow 通过 RPC 回报（Channel），Timer 只做低频对账，就能避免。
- rubric 没覆盖的问题：每次派发和完成都要拿 RPC 也用的 `sessionState` 锁，突发提交时 RPC 锁冲突会变多；controller 用 30 秒有界退避兜底，最后返回 `retry-later`，可以接受。
- 超出需求的范围：regrade 流程和会话结束后单独开的 `regrades-<session>` 队列，增加了复杂度，不扣分（属于 "not scored" 的可选项）。
- 单个 `DispatchSheets` 每次只派一份，吞吐取决于 Step 调度延迟；与 rubric 参考的 10 个 worker 池等价，并发上限同样是 10。

9/9
