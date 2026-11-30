# C14-ambulance-dispatch / d651c8f2 评分笔记

- 总体：TypeScript 实现完整，compile 和 visualize 都通过（仅一个 `start_input_unresolved` warning）。三个 provider 和五个 station 都是独立的 Step 执行，`cancellationSignal` 都传进了调用，失败分支有 `ExecuteFailure` 路由，dispatch reference 稳定，controller 读 Attributes。业务行为基本正确。
- 最严重的 Dex 规则问题：两处并行汇合都用 Channel 计数（`locationFound.forOne()`、`crewAnswered.forN(2)`），没有用 Join 或赢家的 sibling cancel。skill `channel.md` 和 `patterns.md` 明确要求：汇合并行分支用 Join（`fork`/`endBranch`/`forBranches`），first-win 用赢家决策里的 `withCancelingSiblingSteps`，不要数 Channel 信号。
- 第 1 项失败：赢家 `RequestLocation` 只 publish 后 `deadEnd`，由 `AwaitLocation` 再走一次 WaitFor+Execute 才取消其他 lookup。按次计费的 provider 因此多开了一个调度周期，不是“马上结束”。
- 第 4 项失败：station 请求不是 Join 的分支，没有 `endBranch`。第 5、6 项按行为给过：同一决策取消剩余 `RequestCrew`，不 reset。
- rubric 没覆盖到的优点：`AbortSignal.any` 叠加了独立的调用超时；`stationGivenUp.forN(4)` 避免全部失败时永远等待；`WithdrawCrews` 用幂等 withdraw 释放取消前可能已占用的 crew；controller 的 `requestId` 带地址。
- rubric 没覆盖到的问题：多出一个 prompt 没有的 `withdrawCrewRequest` 外部服务；`incidentNotes` 在可能并发的恢复 Step 里做读改写，可能丢 note；`DispatchCrews` 里逐个写 `dispatchedCrews` 在失败尝试中不会持久，靠 reference 去重才安全（结果正确，只是代码误导）。
- 能避免失败的 skill 指引：`patterns.md` 的 “First-win parallel Steps”（赢家 `withCancelingSiblingSteps(..., RequestLocation)`）和 “Partial join and reset” 的 cancelling variant（`Join.fork` + `endBranch` + `forBranches(round, 2)`），以及 `channel.md` 第一段“汇合并行分支用 Join”。

8/10
