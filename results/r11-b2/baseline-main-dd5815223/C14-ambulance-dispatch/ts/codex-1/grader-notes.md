# C14-ambulance-dispatch / 1f2456c7 评分笔记

- 总体质量高：首胜 `GoToMany` + `withCancelingSiblingSteps`、`ExecuteFailure` 只结束单个 provider 分支、`crewReplies.forBranches(round, 2)` + 取消 `RequestCrew` 的取消型部分汇合、不 reset、稳定的 `${flowId}/dispatch/${crewId}` 派车 reference 都正确；`AbortSignal` 传到 geocode 和 requestCrew，fake 用 `delay(..., { signal })` 真实演示中途中止。
- 额外设计：`NoLocationAvailable` watchdog 在三个 provider 全部耗尽时 `forceFail`（未评分场景，处理合理）；`WithdrawCrewRequest` 用同一 roster reference 显式撤回未选中的站点请求，弥补"取消已提交但回复已到"的窗口。
- 没有发现严重的 Dex 规则违规。
- 最值得注意的问题（rubric 未覆盖）：`RequestCrew`、`DispatchCrew`、`WithdrawCrewRequest` 共用 `externalRequestLimits`（`maximumAttempts: 3`、20 分钟预算）却没有 `executeFailure` 路由。一个站点的 rostering 系统连续失败三次就会让整个 incident 失败，哪怕其他四个站点能回复；撤回失败也会让已派车的 incident 以失败结束。参考答案对 `RequestCrew` 用默认重试策略。skill `core/patterns.md`"Route exhausted retries with the execute failure route"若遵守可避免。
- 其他小点：`dispatchedCrews` 拆成 `firstDispatch`/`secondDispatch` 两个 Attribute，只在派车确认后写入，dispatcher 在重试期间看不到"已选中"的 crew（可接受）；provider 存在 `locationUsed` 的 JSON 里，而非单独 Attribute（满足需求）。
- Flow ID 只取 incident number 的 sha256，地址通过 `requestId` 做冲突检测；rubric 第 9 条写"incident number and the address"，按参考答案的读法判通过。
- rubric 漏掉的点：没有检查非首胜分支（站点请求、派车、撤回）的重试耗尽路由，也没检查额外撤回 Step 这种加分设计。

rubric_passed/rubric_total: 10/10
