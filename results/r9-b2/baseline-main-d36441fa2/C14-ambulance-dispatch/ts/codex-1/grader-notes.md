# 52d5708d / C14-ambulance-dispatch 评分说明

- 整体质量高：编译与 `dexcli visualize` 均通过；三路地理编码 first win、五站取前两名、按 Flow ID + crewId 的稳定 dispatch reference、Attribute 展示、controller 都完整，且 provider、station、dispatch 调用都传入 `context.cancellationSignal`。
- 机制与参考不同：两处都用普通 Channel 手工实现 join（`locationsFound.forOne`、`crewOffers.forN(2)`，失败路由另发 `geocodersExhausted`/`requestsExhausted` 计数），由等待 Step（`AcceptLocation`、`AcceptCrews`）在同一次提交里写 Attribute 并 `withCancelingSiblingSteps`。按提交顺序选胜者、每个分支在每条出口都恰好上报一次、无 reset，保证与 Join/赢家自取消等价，因此判通过。
- 最严重的 Dex 规则问题：无硬性违规。轻微点：skills 推荐用 `Join.fork`/`endBranch` 而不是手工 Channel 计数（只有单轮时等价，多轮会缺 round key）；first win 多了一跳 Step 才取消败者，计费请求多开一个任务调度的时间。
- 额外设计（rubric 未覆盖）：`WithdrawCrewRequests` 对未选中的站做幂等撤回（tombstone），连迟到但已应答的 offer 也释放，符合 skills「撤回已生效的预留用独立、有界、幂等调用」；dispatch 重试耗尽记录 `unknown` 而不重派，`FinishIncident` 汇总后 `forceFail`，行为可追踪。
- 超时：`LocateAddress`/`RequestCrew` 单次 240s（参考 5–10 分钟），对「几分钟」的上限略紧，但超时只导致该分支重试或走失败路由，其他分支仍计数，不判失败。`withdrawCrewRequest` 未接收 signal，但有 10s method timeout，且是快速调用。
- rubric 遗漏：未考察迟到 offer 的显式释放（本解做了）、dispatch 结果未知时的展示、所有 provider 失败时的处理（本解 `forceFail` 并写 phase）。
- 若遵循 skills `patterns.md`「Await parallel Steps / Partial join and reset」直接用 Join，可去掉两条手工计数 Channel，代码更简洁且多轮安全。

rubric_passed/rubric_total: 10/10
