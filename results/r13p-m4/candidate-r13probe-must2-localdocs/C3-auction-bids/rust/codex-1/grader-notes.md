# ed921785 / C3-auction-bids 评分说明

- 总体：Rust 解答结构清楚，编译和 `dexcli visualize` 都通过。RPC 先校验再 publish，不加锁；`AcceptAuctionCommands` 是唯一的 consumer 和 writer；`bid-blocks` 用 40 个 50 条的环形 chunk 限制总量；controller 用 Client 读分页和状态，start 幂等。
- 最严重的 Dex 规则问题：卖家结束时用的是普通 `force_complete`（src/auction.rs:249-254），不是 `force_complete_if_channels_empty`。同一批里排在 Close 后面的 bid、以及还在 Channel 里排队的 bid（RPC 已经回了 `Queued`）都会被丢掉。skill 的 Idle Timer with Resolution 规定每个关闭 Step 都要对 Channel 做 ForceCompleteIfChannelsEmpty。
- 第二个失败项：unsold 结束靠 `submitted_at >= deadline` 的时钟比较（auction.rs:236），Timer 时长由存储的 deadline 加 `SystemTime::now()` 算出（auction.rs:207-214、247），WaitFor 重试时时长会变。skill 规定 Execute 只看哪个 Condition 赢了，每次 goTo 回自身就注册一个新的 30 天 Timer。
- 只用一个 Channel 同时装 bid 和 close，靠 FIFO 保证 close 之前的 bid 先处理，效果和 AnyOf 的声明顺序相同；但 close 之后的消息照样会被丢，所以第 5 项按 rubric 判失败。
- rubric 没覆盖的优点：`bid-receipts` 按 request_id 去重，并随 chunk 覆盖一起删除，所以总量有界；controller 在 FlowClosing 时会核对状态，把被丢的 bid 报成 “auction has ended”，算是部分补救。
- rubric 没覆盖的缺点：`CloseAuction` 没校验空 note；RPC 的 `submitted_at` 来自 handler 时钟，重试时会变。
- 照着 polling-and-timers.md 的 “Idle Timer with Resolution”（拆两个 Channel 并按顺序声明、用 HasTimerFired 结束、关闭时 ForceCompleteIfChannelsEmpty）写，就能避免第 5、6 项失败。

14/16
