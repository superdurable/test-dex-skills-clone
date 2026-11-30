# C14 c65de085 评分笔记

- 总体：质量较好。compile 与 visualize 均通过。first win 用 `goToMany` 起三个 `GeocodeWithProvider`，赢家 `withCancelingSteps` 取消其余 lookup，并传入 `context.cancellationSignal`；每个 provider 有有限重试，`ExecuteFailure` 路由到 `GiveUpProvider`，它只 `deadEnd` 本分支。
- 最值得指出的偏离（不算硬违规）：五个站点的 partial join 没有用 Join `forBranches(round, 2)`，而是每个回答都 `goTo(AcceptCrewAnswer)`，在 `crew-answers` 锁下用 Attribute 计数（src/flow.ts:166-188）。功能上等价：结果持久、按 stationId 去重、锁串行化、第二个回答在同一个 decision 中取消其余 `RequestStationCrew`。但 skill「Fork and join」写的是“application keeps no counter”，k-of-n 应该用 Join；按评分规则 2，替代机制保证相同，所以判 pass。
- 位置记录不在赢家的 commit 里，而是在下一个 `AcceptLocation` 中加锁、先查重后写入（src/flow.ts:101-110）；位置作为 Step input 持久保存，没有竞态，判 pass。
- 业务 bug（rubric 没覆盖）：`AcceptCrewAnswer` 计算要撤回的站点时硬编码了 `station-1..5`（src/flow.ts:179），没有用 `nearestStations` 返回的真实站点。换成真实服务后，额外的 `WithdrawStation` 会撤回错误的站点；不过取消 Step 本身仍会中止进行中的请求。
- 额外设计：`WithdrawStation` 对未选中的站点再做一次幂等撤回作为补偿，还有 `GiveUpStation`、`FailDispatch` 等失败路由；这些超出 prompt 但无害。`WithdrawStation` 用默认 timeout，没有传 signal（它的接口不接受 signal）。
- dispatch reference 用的是 `flowId + crewId`，不是 stationId；两者都稳定，符合要求。
- 本题无 WaitFor；heartbeat timeout 为 10 分钟，大于 provider 的分钟级响应时间；TS 用 AbortSignal，不涉及阻塞 I/O 的 client timeout。
- rubric 遗漏：没有检查撤回目标是否来自真实站点列表；对 Attribute 计数替代 Join 也没有明确的判定。
- 避免偏离应遵循的 skill 指引：core/patterns.md「Partial join and reset」的 cancelling variant（Join fork + `forBranches` + sibling cancel），以及 typescript/patterns.md 中的 `partial-joins.ts`。
- 10/10
