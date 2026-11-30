# 15e75706 / C3-auction-bids 评分说明

- 总体质量较高：Rust 编译和 `dexcli visualize` 都通过，`.local/verification.log` 显示校验拒绝、幂等重放、2,078 笔并发出价、保留 2,000 笔和分页都实测通过。
- 设计：bid 和 close 共用一个 FIFO Channel `auction-actions`，RPC 无锁、只发布。`RecordAuctionActivity` 是唯一消费者，按 50 笔一页分块写入 `bid-pages`。归档时由单独的 `PruneExpiredBidPage` 删除最老的一页。
- 最严重的 Dex 规则问题：关闭时没有 drain（item 5）。`CloseAuction` 用 `graceful_complete`，不是 `force_complete_if_channels_empty`。另外 `auction.rs:261` 的 `break` 会把同一批里 Close 之后已消费的 bid 直接丢掉。Close 发布后、`END` 写入前到达的 bid，RPC 照样返回 `Queued`，Flow 完成时这些 bid 都被丢弃。controller 事后会告诉出价人 `Ended`，但这违反 skills 的规定：「Every closing Step completes with ForceCompleteIfChannelsEmpty」（patterns.md:562），以及 channel.md:32 的「Drain a Channel before a graceful close」。
- 同一个问题也出在 Timer 结束分支：Timer 赢了之后才提交的 bid 也不会被回收。rubric 只在 item 5 检查 drain，没有检查 unsold 分支。
- item 6 判为通过，属于替代机制：每轮都重新设一个 durable Timer，时长由 `DEADLINE_MS - now` 算出。到期由 Timer 触发，不是用时钟比较代替 Timer。skills 允许「读时间来计算 schedule」。不过直接用 `Timer(30 days)` 更简单。`remaining == 0` 分支只等 Timer，会把排队中的 bid 晾在一边。
- item 8 判为通过：没有显式的 oldest-chunk 字段，最老保留页由 `BID_COUNT` 推出。`range(1, 50)` 保证一批最多跨一个页边界，所以不会漏删。
- rubric 没覆盖的优点：`bid-receipts` AttributeMap 提供按 request_id 的幂等确认，并和页一起删除，保持有界。单 FIFO Channel 让 close 和 bid 的先后精确可定。controller 区分 `Unconfirmed` 和拒绝，对超时做了 reconcile。
- rubric 没覆盖的缺点：README 把「accepted」重新定义为消费者已提交，于是 RPC 返回 `Queued` 的 bid 可以被静默消费。controller 依赖 30 秒的 `wait_for_attribute_map_instance_match` 来确认出价，复杂度偏高。
- 按 skills 的 Idle Timer with Resolution（Inbound event loop）模式去做，就能避免 item 5 的失败：每个关闭 Step 都用 `force_complete_if_channels_empty`，fallback 回到等待 Step。另外 Close 之后的 bid 不能在 Execute 里 `break` 丢掉。

15/16
