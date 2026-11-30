# 055fe02c / C3-auction-bids 评分说明

- 整体质量较高：`place_bid` 只校验并 publish，不加锁；`RecordBids` 是唯一消费者和唯一写者，按 Channel 顺序追加；50 条一块写入 `bid-chunks`，删除第 41 块之前的旧块，状态有界；Timer 每次循环重建；结束时用 `force_complete_if_channels_empty` 排空。compile 与 visualize 均通过（只有 2 个 `lock_requirement_not_declared` warning）。
- 用一个 FIFO Channel（`lot-intake`）同时承载 bid 和 end marker，代替 rubric 要求的"两个 Channel + AnyOf 声明顺序"。先到的 bid 一定先被记录，保证相同，第 5 项按替代机制判通过。
- 唯一失败（第 9 项）：`get_bids_page` 用"从当前最新一条往回数的页码"分页，不是锚定在不可变 chunk 上的 token；读的过程中有新 bid，每页都会整体平移，往回翻页会重复看到 bid。按 skill `flow-shapes-and-state.md` 的 Sequentially chunked AttributeMap（返回本页记录和更早一页的 token，被删的 token 返回 not found）实现就能避免。
- 最严重的 Dex 规则偏差：`end_auction` RPC 直接写 `lot-status`、`lot-end-reason`、`lot-closing-note`，而 `RecordBids` 会读 `lot-status`。这违反了 skill Idle Timer with Resolution 的"RPC 只校验并 publish，不写等待 Step 读或锁的 Attribute"。由于有排空逻辑，目前没有造成丢失。
- rubric 没覆盖到的缺陷：`ExpireLot` 标记 unsold 后 `go_to(RecordBids)`，没有新消息时要再等一个完整的 30 天 Timer 才 complete，run 多挂 30 天；另外和超时竞争的 bid 会被接受并记录在一个已标成 unsold 的 lot 上。skill 的 `CloseInactive` 直接 `forceCompleteIfChannelsEmpty`，有消息才回到等待，这样就不会多等，也不会出现这种状态矛盾。
- rubric 没覆盖到的优点：controller 遇到 RESOURCE_EXHAUSTED 时用固定 request_id 重试，突发 bid 超过 Channel 容量时既不丢也不拒；README 写了测过 2,600 个并发 bid。
- 小问题：`idle_seconds` 由启动方通过 input 传入，可以把 30 天改短，代码注释写明只用于测试。

15/16
