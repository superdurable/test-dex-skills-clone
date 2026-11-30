# f6c6dc40 C3-auction-bids 评分笔记

- 整体质量较好：RPC 只校验并 publish，无锁；`CollectBids` 是唯一 consumer 和唯一 writer，seq 来自 `BID_COUNT`；30 天 Timer 每次 `go_to(CollectBids)` 重新注册，`has_timer_fired()` 决定 unsold；50 条一块的 AttributeMap 加按块删除保留 41 块；Controller 用 Client 读 Attribute 和 map instance 分页。compile 和 visualize 都通过（只有 2 个 `unused_resource` warning）。
- 最严重的 Dex 规则问题（第 5 项）：结束时没用 `force_complete_if_channels_empty`，而是先用 `NEW_BIDS.pending_messages` 快照 drain，再 `graceful_complete`。快照之后、commit 之前，`END_NOTES` 已被消费、`STATUS` 还不是 ended，这时 `place_bid` 会接受出价并返回 accepted，Flow 完成后这条出价就丢了，违反"accepted bid must never be lost"。Timer 赢的路径也有同样的窗口。另外 `END_NOTES` 声明在 `NEW_BIDS` 前面，同时就绪时 end 先赢。
- 第 7 项失败：`execute_load_attribute_maps=(BID_CHUNKS,)` 每次执行都加载整个 map（最多约 2,050 条出价），只为调用 `get_all_instance_keys` 判断 key 是否存在；append 本应只加载当前块。
- rubric 没覆盖的优点：`MAX_BATCH=500` 和 README 里说明了 Channel 默认 1000 条 pending 的上限；分页 cursor 用 seq，稳定；本地 demo 跑过 2,300 个并发出价。
- rubric 没覆盖的缺点：`place_bid` 在 controller 和 RPC 里重复校验（无害）；`expire_idle_timer_now` 靠 `FINISHED_WAITS` 推算 StepExecutionId，只用于验证；分页时先读 count 再读块，两次读之间块可能被删，这时页会变短（可接受）。
- 第 5 项的对应 skill：`core/patterns.md` 的 Idle Timer with Resolution（每个结束 Step 都用 ForceCompleteIfChannelsEmpty，先声明 reply Channel），以及 `core/channel.md` 中"pending-message read is a snapshot"、Drain an external Channel。
- 第 7 项的对应 skill：`python/primitives.md`（判断一个已知 key 时加载该 instance 再读，`get_all_instance_keys` 需要加载整个 map）和 Sequentially chunked AttributeMap（只加载 `current`）。

14/16
