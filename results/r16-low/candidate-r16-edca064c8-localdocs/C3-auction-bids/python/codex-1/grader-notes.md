# C3-auction-bids / c3b56e40 评分笔记

- 整体质量高：无锁 publish 到单个 `auction-commands` Channel（出价和卖家关闭共用，按 Channel 顺序处理），唯一消费 Step `AwaitAuctionActivity` 按序写入 AttributeMap，`EndAuction` 用 `force_complete_if_channels_empty` 回到 drain，卖家关闭和不活跃关闭都不会丢出价；不活跃关闭时有新出价会回到正常出价等待，状态不会误报 unsold。
- 最严重的 Dex 规则问题：Timer 时长由存储的时间戳计算（`process.py:126-131`：`LAST_ACTIVITY + 30d - datetime.now()`，`LAST_ACTIVITY` 来自 RPC 的 `datetime.now()`，`process.py:194`）。WaitFor 依赖 Worker 本地时钟，不同 Worker 间的时钟偏差会移动 30 天截止时间；rubric 第 6 项明确判失败。按 skill 的 Idle Timer 模式（`timer.md`：每次接受活动后回到新建 Timer 的 Step，固定 `Timer.by_duration(INACTIVITY)`）即可避免，`python/primitives.md` 也提示用 `context.flow_started_at` 而非 `datetime.now()`。
- 第 7 项按“等价分区布局”判通过：每条出价是一个 AttributeMap 实例（块大小为 1），追加只写一个实例、不加载；分页一次 `get_attributes` 读 50 个实例。比参考答案的 50 条一块多了实例数量，但状态有界、无整体重写。
- 第 8 项：没有单独的“最旧保留块”字段，由 `BID_COUNT - 1999` 推出，视为等价状态字段。
- 第 2 项备注：controller 对 Channel 满（RESOURCE_EXHAUSTED）用同一 request_id 无限退避重试，优于 rubric 要求；UNAVAILABLE 等传输错误最多 9 次后抛出，不属于他人出价造成的拒绝。
- rubric 未覆盖的优点：bid/close 均带稳定 request_id 可安全重试；金额用 `Decimal` 字符串避免浮点；对 bidder、金额、note 设了大小上限以控制状态预算；README 说明了本地运行和保留期配置。
- rubric 未覆盖的不足：卖家关闭在 Step 记录 `SELLER_CLOSE` 之前仍会接受新出价（README 已说明并会记录这些出价）；出价被接受时的确认只表示已入队，记录要等 Worker 处理。
- 15/16
