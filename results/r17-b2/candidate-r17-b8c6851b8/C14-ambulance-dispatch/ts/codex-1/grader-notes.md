# C14 cf5a0ad7 评分笔记

- 总体质量较高：地址定位是标准的 first-win 设计（`GoToMany` 三个 `LocateAddress` + `withCancelingSiblingSteps`），失败 provider 经有界重试后走 `ExecuteFailure` -> `RecordProviderFailure` -> `deadEnd`，另有 `NoLocation` 通过 Channel `forN(3)` 处理三家全失败；dispatch 每个 crew 一个 Step，reference 来自 incident number + crew ID，日志里 `timeout_after_apply` 后重试被去重。
- 最严重的 Dex 规则问题：五个站点的 crew 请求放在一个 `RequestCrews` Step 的 Execute 里进程内竞速（`services.ts` `firstTwoCrews`），没有五个独立的持久分支（Join fork 或每站一个 Step）。Worker 崩溃或 attempt 失败时会重新向五个站全部发请求，选中哪两个 crew 也不由 Dex 提交顺序决定。
- 取消本身是对的：第二个答复到达后 `withdrawal.abort()` 立即关闭其余请求，日志中多次出现 rostering `aborted_by_client`；因此按 rubric 第 5 项单独计分为通过，结构缺陷只在第 4 项扣分。
- 超时预算符合要求：`LocateAddress` heartbeat/method 195s，`RequestCrews` 315s，均长于服务文档时长，重试有界；所有调用都传了 `AbortSignal`，另加了逐次 client timeout（非必须）。
- 站点来自 `GET /stations/nearest`（`FindStations`），未硬编码。
- rubric 未覆盖的优点：controller 用 `requestId` + `IdReusePolicy.DISALLOW`，同一 incident number 不同地址返回 409；`selected-crews` 与 `dispatch-outcomes` 分开，dispatcher 能看到 pending/confirmed/unconfirmed。
- rubric 未覆盖的不足：dispatch 两条分支任一最终未确认就 `forceFail` 整个 run（可接受替代，未计分）。
- Objective：compile pass；harness 的 visualize 为 error，复跑确认原因是 workspace 中缺 `typescript` 包（`typescript_analyzer_failed`，环境问题），agent 自己的 `.verify/graphs/ambulance-dispatch.json` 为 `valid: true` 且有两条 cancel 边，因此记为 skipped。
- 能避免第 4 项失败的 skill 指南：`references/core/patterns/parallel.md#partial-join-and-reset` 和 `references/typescript/patterns.md` 中的 partial join（Join fork 五个 `RequestCrew` 分支，join Step 等 `forBranches(round, 2)`，在同一决策中取消 sibling `RequestCrew`）。

rubric_passed/rubric_total: 9/10
