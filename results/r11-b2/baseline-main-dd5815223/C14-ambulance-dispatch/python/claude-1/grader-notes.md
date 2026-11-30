# d62dcc80 / C14-ambulance-dispatch 评分说明

- 总体质量：业务行为基本正确且考虑周到。三个 geocoder 并行，失败路由有界（3 次重试后进 `GeocodeFailed` 再 `dead_end`）。第二个站点应答时，在同一个 decision 里取消其余 `RequestCrew` 并派车。派车 reference `<incident>:<crew_id>` 在重试间稳定。所有 Attribute 和 Channel 都在 schema 里，长调用的 method 与 heartbeat timeout 都是 10 分钟，async Execute 能被 SDK 的 cancel_task 取消。compile 和 visualize 都通过（只有一个 `start_input_unresolved` warning：`IncidentRequest` 从 `models.py` 导入）。
- 最严重的 Dex 规则问题：两处汇合都用 Channel 加逐条 `for_one` 的收集循环（`AwaitLocation`、`AwaitCrews`），没有用 Join 的 fork/`end_branch`/`for_branches(round, 2)`，也没有用 winner 自己的 sibling cancel。skill `core/channel.md` 写明"To join parallel branches, use a Join"，`patterns.md` 也要求优先用现成 pattern，不写 ad hoc coordination loop。因此第 4 项不通过。
- 第 1 和第 5 项按"替代机制、保证相同"判通过：取消按 Step 类型（`with_canceling_steps`）在收集 Step 的同一个 decision 里提交，没有重复写入，也没有竞态。代价是取消比 winner 自己提交时晚一个 decision，按分钟计费的 loser 会多跑这一轮。
- rubric 没覆盖的优点：`RequestCrew` 被取消时，用 `asyncio.shield` 做一次有界、幂等的 `withdraw_crew`；另有 `WithdrawRemaining` 释放所有未选中的站点；controller 的 `request_id` 带 address 摘要，同一 incident 换地址会报 `IncidentConflict`；全部 provider 失败或可用 crew 不足时显式 `force_fail` 并写 status。
- rubric 没覆盖的缺点：`DispatchCrews` 与 `WithdrawRemaining` 并行，后者没有设置 StepOptions（用默认值，问题不大）；`AwaitCrews` 的失败计数靠 Step input 传递，逻辑比 Join 更复杂、更容易出错。
- 超时：fake 都是 async，能响应取消，不需要额外的 client timeout。
- 怎样能避免失败项：按 skill `core/patterns.md` 的 "Partial join and reset" 取消变体（`Join.fork` + `end_branch` + `for_branches(round, 2)` + `with_canceling_sibling_steps(RequestCrew)`）和 "First-win parallel Steps"（winner 在自己的 decision 里 `with_canceling_sibling_steps`）写，再遵守 `core/channel.md` 的"汇合并行分支用 Join"。

9/10
