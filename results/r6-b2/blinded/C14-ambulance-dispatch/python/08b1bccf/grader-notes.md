# C14 ambulance dispatch / 08b1bccf 评分笔记

- 整体质量较高：Python async Step，三个 provider Step 类型（属于“不计分的可接受替代方案”）加 GoToMany、bounded retry 和 `on_execute_failure_proceed_to` 放弃路由；五站 Join fork、`for_branches(round, 2)` 加兄弟取消、稳定的 dispatch reference、Controller 读取 Attributes，都正确。compile 和 visualize 都通过。
- 最严重的 Dex 规则问题：`_geocode_options`（flow.py:136）给三个 `GeocodeWithProvider*` 的 Execute 都加了 `LOCATION.lock()`。Dex 在整个 method call（含 retry backoff）期间持有锁，所以三个 provider 是串行调用：A 失败重试 3 次（最长 20 分钟）期间 B、C 一直排队等锁。这正是 rubric 第 1 条判失败的“依次调用 provider”，同时违反“不要持锁做远程 I/O”。winner 已经用兄弟取消淘汰其他 lookup，`LOCATION` 这个锁本来就不需要。
- 加分（rubric 没覆盖）：被取消的站点请求在 `CancelledError` 里主动撤回并重新抛出；另有 `WithdrawUnusedStationRequests` 用幂等的方式撤回“取消前已应答”的站点；20 分钟 Timer 兜底不足两个应答的情况；heartbeat timeout 按无声调用时长设置。
- 小问题（不计分）：`AwaitTwoCrews` 的 Timer 分支里，在 Timer 胜出后才提交的 branch 结果会被忽略，属于兜底路径；`DispatchCrews` 一次重试会重复两个 dispatch 调用，因为服务端会丢弃重复 reference，所以安全。
- rubric 遗漏：第 10 条只查 WaitFor、schema 和超时，没检查“锁覆盖外部调用”这类锁的误用；这个问题只能从第 1 条间接扣分。
- 如果遵循下列 skill 指导就能避免：`core/step.md`“Retry snapshots and locks”（锁持有到 method call 结束，含 retry）、`core/attribute.md`“Locks”（锁会串行化声明了同一个锁的 Step）、`core/patterns.md`“First-win parallel Steps”（winner 用兄弟取消即可，不用锁来争先）、`go/primitives.md`“Do no remote I/O while holding locks”。
- rubric_passed/rubric_total: 9/10
