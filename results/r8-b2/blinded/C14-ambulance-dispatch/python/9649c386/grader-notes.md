# C14 ambulance dispatch / 9649c386 评分笔记

- 整体质量高：编译和 `dexcli visualize` 均通过；三路 geocode first-win、五站 Join `for_branches(round, 2)` + sibling cancel、按 `flow_id:crew_id` 去重的派车、Attribute 可读、controller 齐全。
- 第 1、3 项用了与 rubric 不同的机制：胜者只往 `LOCATIONS` Channel publish 并 `dead_end()`，由协调 Step `SelectLocation`（`for_one`）写 `LOCATION` 并 `with_canceling_sibling_steps(LookUpAddress)`。经 SDK `step.py:695` 确认 sibling 指同一 `from_step_execution_id`，`SelectLocation` 与三个 lookup 同源，取消有效；只有一个 location 被写入且与 cancel 同一 commit，保证等价，判通过。代价是落败的 lookup 多计费一次 Step 调度的时间。
- 最主要的 Dex 规则问题（rubric 未覆盖）：`DispatchCrew` 和 `WithdrawRequests` 用 `asyncio.to_thread` 包同步阻塞调用，无法感知 cancellation，fake 也没保留真实 client 应有的 timeout 参数；默认 method timeout 到时线程仍会继续跑。skill 里“阻塞调用要自带 client timeout”的规则可以避免。
- 额外设计：`WithdrawRequests` 对未选中站点再做一次显式撤回（含与截止时间赛跑的站点），以及 `ConfirmDispatch` 用 Channel 汇总后 `force_fail`/`graceful_complete`，都超出需求但没有违反规则。
- `RequestCrew` 没有设置 bounded retry 或 failure 路由（rubric 未要求，题目说站点从不拒绝）。
- 全部 provider 失败时 `force_fail`，属于“不计分”的场景。
- rubric 未涉及的优点：start 用 `request_id` 区分同号不同地址的冲突；fake 用 SQLite 让去重跨 Worker 重启生效。

10/10
