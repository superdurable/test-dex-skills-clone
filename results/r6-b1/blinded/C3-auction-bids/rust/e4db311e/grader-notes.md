# C3-auction-bids / e4db311e 评分说明

- 整体质量较高：Rust 编译与 `dexcli visualize` 均通过；`PlaceBid` 先校验再 publish 到 `bids` Channel，无 lock；`AwaitBid` 是唯一消费者和唯一写者，`AnyOf` 中 `bids` 先于 `closings` 声明，`CloseSeller`/`CloseIdle` 用 `force_complete_if_channels_empty` 排空后才结束。
- 存储：50 条一块的 `bid-chunks` AttributeMap，只 load `current`，归档时删除 `first-2000` 的旧块，总量有界；分页通过 Client `get_attributes` 只读需要的块，newest first，带 `next_before` token。
- 最严重的问题（item 6）：`AwaitBid.wait_for`（src/flow.rs:105-118）用 `now_millis() - LAST_BID_TIME` 计算剩余时长再建 Timer，`LAST_BID_TIME` 来自 RPC 里的 Worker 时钟（flow.rs:66）。这正是 rubric 明确判 fail 的"last-bid 时间戳与时钟比较"；依赖 Worker 时钟同步，且 backlog 时 `LAST_BID_TIME` 只在处理时更新，与 README 自述不完全一致。正确做法是每次 loop 回到同一 Step 时直接注册新的 `Timer(30 days)`。
- 次要：未单独保存 oldest kept chunk 字段，而是由 `next-sequence` 推导（main.rs:66），等价，判 pass；分页先读 sequence 再读 chunk 不是原子的，rollover 竞争时可能返回不满 50 条的页，影响很小。
- 次要：WaitFor 读本地时钟不违反 step.md（只读、可重复），item 15 判 pass，但这是 item 6 失败的根源。
- rubric 未覆盖：README 中对重复 RPC 无去重、Worker 时钟偏差的说明很坦诚；`CloseIdle` 同时检查 `closings` 为空，避免超时与卖家关闭竞争时丢失关闭说明，是加分点。
- 可避免失败的 skill 指引：patterns.md 的 "Idle Timer with Resolution (Inbound event loop)" 和 timer.md:22 "After each accepted activity in an inactivity window, return to a Step that creates a new Timer."，按此即可不需要时间戳。

15/16
