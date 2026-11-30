# c7b1e05c / C3-auction-bids 评分笔记

- 整体质量高：place_bid/end_auction 只校验并 publish 到 `lot-events` Channel，无锁；`AwaitBids` 用 `AnyOf(EVENTS.for_range(1..100), Timer 30d)` 循环，追加到 50 条一块的 `bid-chunks` AttributeMap（只 load `current`），保留 40 个归档块并记录 `Ledger.oldest_retained`；两条结束路径都用 `force_complete_if_channels_empty`。compile 与 visualize 均通过。
- 最严重的 Dex 规则问题：RPC 依据 Step 写的 `lot-status` 拒绝请求（lot_flow.py:251,258）。Timer 先赢、又有竞争出价时，`AwaitBids:217` 先把状态写成 ended/unsold，fallback 回到 AwaitBids 后才在 229 行改回 open；这段窗口内的出价和卖家结束请求会被告知"已结束"，但拍卖其实重新开放，读者也会看到 unsold→open 的回跳。skill 的 Inbound event loop 规则（RPC 只校验并 publish，不依赖 Step 写的状态）和 "closing Step 才写结局" 的写法可以避免。
- 偏离 skill 但未扣分：用一个 Channel 混装 bid 和 close（靠 Channel 顺序保证"结束前的出价仍算"，与声明顺序等价）；`DrainBids` 成为第二个消费者（skill 要求等待 Step 是唯一消费者，参考答案改为 fallback 回 `AwaitBids`），因为顺序执行所以没有丢失或并发写。
- `close-requested` 由 RPC 无锁读改写（visualize 警告）；并发两次 end_auction 都返回 accepted，第二个卖家备注被静默丢弃，属小问题。
- 分页用相对最新的页码而不是稳定 token，持续出价时翻页会出现重复（不会跳过）；rubric 第 9 项没区分 offset 与 cursor，按功能给过。
- controller 对 RESOURCE_EXHAUSTED 用同一 request_id 重试 60 秒，之后才报 "busy"，考虑到 Channel 待处理上限，处理得当；rubric 未覆盖这一点（加分项）。
- rubric 漏检：RPC 读取 Step 写的状态导致的竞争窗口、单 Channel 设计、第二消费者，均未在条目中体现。

rubric_passed/rubric_total = 16/16
