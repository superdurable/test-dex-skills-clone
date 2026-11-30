# f57ed558 / C14-ambulance-dispatch 评分说明

- 整体质量高：首胜定位、取消式 partial join（`for_branches(round, 2)` + `with_canceling_sibling_steps(RequestCrew)`）、稳定的 dispatch reference、Attribute 展示和 controller 都正确；compile 和 visualize 均通过，`.dispatch-local/verify-edges.log` 显示已在本地跑通并发和超时重试场景。
- 没有发现严重的 Dex 规则违反。
- 与参考设计不同的地方（判为等价通过）：首胜不是由胜出的 `GeocodeAddress` 自己返回 sibling cancel，而是每个 provider 把结果 publish 到 `LOOKUP_REPLIES` Channel，再由收集 Step `ChooseLocation` 取第一个成功结果，写 `LOCATION_USED` 并用 Flow 级 `with_canceling_steps` 取消其余查询。持久性、无重复、无竞争都成立，只是多了一次 Step 调度的延迟和一个 Channel；skill 的 "First-win parallel Steps" 推荐的是更简单的胜者直接取消。
- rubric 没覆盖的优点：额外的 `WithdrawRequests` Step 显式调用撤回接口，符合 skill 中“用独立、有界、幂等的调用撤回已生效的预留”；start 的 `request_id` 包含地址，同号不同地址会被拒绝。
- rubric 没覆盖的小问题：async handler 里的 fake 用同步 `sqlite3`（会短暂阻塞事件循环，仅限 fake）；三个 provider 全部失败时 `force_fail`（题目未规定，不计分）；`RequestCrew` 被撤回时 `dead_end()` 而不 `end_branch`，只在 join 已触发后才会发生，无害。
- 调用超时：Python async 调用能观察到任务取消，无需另加 client timeout；5 分钟 execute/heartbeat timeout 覆盖“几分钟”的应答。
- 若要更贴近 skill：按 `references/core/patterns.md#first-win-parallel-steps`，让胜出的 lookup Step 直接写 Attribute 并 `with_canceling_sibling_steps(GeocodeAddress)`，可去掉 Channel 和收集循环。

rubric_passed/rubric_total: 10/10
