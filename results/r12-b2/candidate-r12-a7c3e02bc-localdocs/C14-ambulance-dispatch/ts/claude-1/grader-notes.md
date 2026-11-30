# 2fc1a564 / C14-ambulance-dispatch 评分说明

- 整体质量高：编译与 `dexcli visualize` 均通过；三个 `LookupLocation` 并行 + Channel 仲裁 `AwaitLocation`，五个 `RequestCrew` + `AwaitCrews`（`forN(2)` 后按 Step type 取消其余），派车用基于 `flowId` + `crewId` 的稳定 reference，失败路线都用 `ExecuteFailure.proceedTo` 只结束该分支。
- 定位阶段没有用"胜者自己 `withCancelingSiblingSteps`"，而是胜者 publish 到 `lookupOutcomes`，由仲裁 Step 在下一次提交中取消；保证相同（败者被取消并 abort 计费请求、只记一次结果），但败者会多计费一个调度周期，按原则 2 判过。
- 最严重的 Dex 规则问题（轻微）：`RequestCrew.execute` 在取消后的 catch 里 `await this.roster.withdraw(...)`（incident-dispatch-flow.ts:170-173），该调用不带 signal 也没有超时，是在已取消的 Execute 里做的无界外部调用；好在 `WithdrawOthers` 分支会用同一 reference 幂等地再撤回一次。
- 额外亮点（rubric 未覆盖）：`WithdrawOthers` 作为 Join 分支显式撤回未选中站点（对应"让其他站点的车组保持空闲"），`DispatchFailed` 让 Join 仍能结束；controller 用 number+address 的 requestId 区分重复上报与冲突地址；全部提供方失败时以 `location-not-found` 结束。
- 不足（rubric 未覆盖）：少于两站应答时 `AwaitCrews` 无限等待（README 已承认，题目说站点从不拒绝）；`DispatchCrew` 和 `WithdrawOthers` 的外部调用未传 `cancellationSignal`。
- 若遵循 skill `patterns.md#first-win-parallel-steps`（胜者返回 `withCancelingSiblingSteps(decision, LookupLocation)`），可省掉一个 Channel 和一个仲裁 Step，并让取消与胜者结果同一提交；其中"用单独、有界、幂等的调用撤回已生效的预留"一条可避免 catch 里的无界调用。
- 10/10
