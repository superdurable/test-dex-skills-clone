# C3-auction-bids / 39e73f4a 评分笔记

- 整体质量：较好。`cargo check` 和 `dexcli visualize` 都通过（有 2 个 unused_resource warning）。整体是单 Step 的 inbound event loop，RPC 先校验、不加锁、publish 到 Channel，`ReceiveCommands` 是唯一的消费者和写入者。存储分块：`active-bids` 最多 50 条，满了归档到 `archived-bids` AttributeMap，并删除 2000 条之前的 chunk。分页走 Client `get_attributes` 读取，状态读取结合 `describe_flow` 和 `head.ending`。
- 最严重的 Dex 规则问题：卖家结束时用 `StepDecision::force_complete`（`src/flow.rs:322`），没有用 `ForceCompleteIfChannelsEmpty`，也没有回到等待 Step 去排空。另外 `src/flow.rs:311` 的 `break` 会丢掉同一批里排在 Close 后面、已经被消费的 bid。RPC 已对这些 bid 返回 `Queued`，它们会被悄悄丢弃。
- 第二个失败（item 6）：Timer 时长由 Head 里存的 deadline 减去 `SystemTime::now()` 算出（`src/flow.rs:247-261`），unsold 结束又靠 `received_at >= deadline` 的时钟比较决定（`flow.rs:284`）。rubric 明确把这两种做法判为失败。
- 设计亮点：bid 和 close 共用一个 FIFO Channel，天然保证结束前的 bid 先记录。Timer 路径用了 `force_complete_if_channels_empty`。`accepted-bids` receipt map 配合 `bid_result` 区分 Queued 和 Accepted。retention 时预先加载将要删除的 chunk 实例。
- rubric 没覆盖的问题（不好的）：超过 deadline 才到的 bid 会被 Execute 丢弃（`flow.rs:284-286`），调用方只能通过 `bid_result` 轮询才知道被拒；"Queued 但之后拒绝"不是 prompt 要求的"立刻告知"。controller 的 `submit` 在 `ResourceExhausted` 时无限重试。
- rubric 没覆盖的问题（好的）：RPC 用 UUID request ID 加 `RpcInvokeOptions::request_id` 做幂等。
- 如果遵守对应的 skill 指导就能避免的失败：
  - item 5：SKILL.md 讲 ForceCompleteIfChannelsEmpty 和 Flow close 会丢弃已消费消息的部分（"When the Flow closes ... the messages it consumed are dropped"），以及 inbound event loop 里 "Replies after the resolution" 的排空做法。
  - item 6：SKILL.md 的 Timers 规则（Timer 的 deadline 是 WaitFor 结果的 Server 时间戳加 duration，handler 只看 Timer 是否 fired），也就是每次回到同一个 Step 时注册新的 30 天 Timer，用 `has_any_timer_fired` 判断 unsold，不要自己维护时钟 deadline。

14/16
