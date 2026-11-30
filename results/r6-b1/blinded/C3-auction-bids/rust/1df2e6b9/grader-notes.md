# C3-auction-bids / 1df2e6b9 评分说明

- 总体质量高：Rust 解答 `src/auction/flow.rs` 采用 inbound event loop：`PlaceBid` 只校验后 publish 到 `accepted-bids`，不加锁；`AwaitBids` 是唯一的消费者和唯一的 history 写入者，`any_of(bids, end, Timer(30d))` 声明顺序正确；`FinishAuction` 用 `force_complete_if_channels_empty` 并回退到 `AwaitBids` 先 drain 再结束。compile 和 visualize 都通过（只有一个 `unused_resource` warning，是 map 经 helper 访问导致的误报）。
- 分块和保留策略正确：每块 50 条，只 load `current`，归档第 index 块时删除第 index-40 块；最旧保留块由 `bid-total` 推算（`oldest_retained_sequence`），与单独存一个 state 字段等价，所以第 8 项判通过。
- Controller 用 `start_flow_with_options` + `IdReusePolicy::Disallow` + `ignore_already_started`，用 Client RPC 下单和结束，用 `get_attributes` 读状态和分页；读取跨多次调用不是原子的，但有一致性校验和重试，已被淘汰的 token 返回空页。
- 没有发现严重的 Dex 规则违反。
- 小问题（rubric 没覆盖）：`FinishAuction` 在 force-complete 之前先写 `lot-status`=Unsold/EndedBySeller；回退时这个临时状态会被提交，读者可能短暂看到 Unsold，而 lot 随后因新出价又变回 Open（参考答案也有同样的临时写入）。
- 小问题：`AwaitBids` 设了 `execute_retry(maximum_attempts(10))`，持续的瞬时错误会让 Flow 失败，而不是一直重试；`FinishAuction` 的 `execute_load_channel` 用不到，但无害。
- 好的地方（rubric 没覆盖）：Unsold 结束也用 channel-empty guard 保护 bids 和 end requests，所以 Timer 触发后才提交的出价会重新打开等待，不会丢；controller 把已结束 Flow 的错误转成 Rejected 或 AlreadyEnded。
- 不需要指出哪条 skill 指引能避免失败：所有项都通过；如果遵循 step.md 里“不要在 Timer 和 Channel 之间做业务优先级”和 patterns.md 里“Replies after the resolution”的建议，状态临时写入的问题还可以再收紧（例如在 completion 才写最终状态）。

rubric_passed/rubric_total: 16/16
