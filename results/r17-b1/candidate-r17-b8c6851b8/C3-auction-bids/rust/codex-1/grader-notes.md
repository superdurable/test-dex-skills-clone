# C3-auction-bids / 04816891 评分说明

- 整体质量：较高。采用「locked RPC 直接写入」设计：`PlaceBid` 和 `CloseAuction` 共用 `auction-state` 锁，序号、单条 bid 写入、超出 2,000 条的删除和新 deadline 在同一 commit；controller 对 `RpcLockConflict` 无上限重试并复用 request ID；分页用只读 RPC 加按序号精确加载 50 个 map instance。compile 和 visualize 均通过。
- 最严重的 Dex 规则问题（item 6 失败）：unsold 结束不是由 `has_timer_fired` 决定，而是在 `AwaitClose::execute` 里用 Worker 时钟比较存储的 `next_idle_deadline_ms`（`src/auction.rs:145`、`316`）；Timer 时长也是「存储时间戳减去 WaitFor 时的 Worker 时钟」（`src/auction.rs:306`）。Timer 按 Server 时钟触发，判断却按 Worker 时钟，时钟偏差时会出现 1 秒 Timer 的反复循环，`GetAuctionStatus` 也会在 Flow 还在运行时按时钟报告 unsold。
- 遵循 skill 的 Idle Timer pattern（`references/core/patterns/polling-and-timers.md#idle-timer`）即可避免：WaitFor 用 `AnyOf(Timer(30 days), ...)`，每次活动回到同一 Step 得到新的 Timer，Execute 里以 `has_timer_fired` 分支到 unsold 结束；bid 走 Channel 或在 Step 中被看到，才能让 Timer 随 bid 重置。
- rubric 没覆盖的问题：skill 原文写明「Computing the rest of the window from a stored timestamp also works」，并允许 admission 时与存储的 deadline 做时钟比较（SKILL.md Timers）。rubric item 6 比 skill 更严格；本次按 rubric 明文判失败。
- rubric 没覆盖的好的一面：admission 时 `place_bid` 也按存储 deadline 拒绝过期后的 bid，状态读取与 admission 一致，所以 item 10 不出现「显示 unsold 却仍接受 bid」。
- rubric 没覆盖的风险：每条 bid 一个 map instance（chunk size 1）可以接受（item 7 通过），但一页需要加载 50 个 instance，比按 50 条分块的 chunk 读放大；skill 的 Sequentially chunked AttributeMap 推荐固定大小 chunk 和 `current` 实例。
- 高并发下 waiting RPC 优先于 waiting Step（SKILL.md Locks），持续竞价可能让 `AwaitClose` 的 execute_lock 等待，但因 bid 本身推迟 deadline，不影响业务结果。
- item 2 说明：设计不使用 Channel，因此不涉及 `limits.maxChannelMessages` 满时的重试；lock conflict 的重试是无上限的，符合要求。

15/16
