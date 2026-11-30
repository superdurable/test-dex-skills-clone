# 42df9a53 / C14-ambulance-dispatch 评分说明

- 总体质量：较好。三个 geocoding lookup 用 `go_to_many` 并行，失败有有界重试和 `GiveUpProvider` 失败路由；dispatch 用稳定的 `incident:station:crew` reference；provider 和 station 调用都是 async 并接收 asyncio cancellation，`RequestCrew` 捕获 `CancelledError` 后 withdraw 再 re-raise；method timeout 和 heartbeat timeout 设置合理；controller 用 request_id 防重复启动。
- 最严重的 Dex 规则问题：五个站点的「先到两个」没有用 Join 的 cancelling partial join（fork + `end_branch` + `for_branches(round, 2)`），而是用 `RecordCrewAnswer` 在 `ROSTER` Attribute 上加锁手工计数（dispatch_flow.py:237-257）。skill `patterns.md` 的 Fork and join 和 Partial join and reset 明确说 Fork 管理分支计数和 round，应用不自己维护计数器。第 4 项因此不通过。
- 第 1 项和第 5 项按行为判通过：胜者不在自己的 decision 里做 sibling cancel，而是多一跳到带锁的 `AcceptLocation` / `RecordCrewAnswer`，再按 Step type 用 `with_canceling_steps` 取消。锁保证只有一个胜者，不会出现 race；代价是 loser 多计费一个 Step 调度的时间。
- rubric 没覆盖的好点：`WithdrawOtherRequests` 和 `ReleaseLateCrew` 显式 withdraw（不计分）；`RecordDispatched` 按 reference 去重；`StationUnavailable` 在可用站点不足两个时 `force_fail`。
- rubric 没覆盖的问题：withdraw 是同步调用，没有 client timeout（fake 无影响，建议加）；`ROSTER` 锁同时被 `RecordCrewAnswer` 和 `StationUnavailable` 用，所有站点答复都串行经过一个锁住的 Step，这正是 Join 本来能省掉的。
- 如果遵循 skill `core/patterns.md#partial-join-and-reset`（cancelling variant：join Step 等 `for_branches(round, n)`，在 Execute 里 `cancelSiblingSteps`）和 `python/patterns.md` 的 Join 说明（`Join(...)`、`join.end_branch`、`join.branch_results`），第 4 项就能通过，也不需要锁和计数器。第一阶段按 `#first-win-parallel-steps` 让胜者直接返回 `with_canceling_sibling_steps(LookupLocation)` 并写 Attribute，会更简单、取消更及时。
- 客观检查：compile pass，visualize pass（0 error，0 warning）。

9/10
