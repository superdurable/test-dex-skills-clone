# C3-auction-bids / eb234652 评分笔记

- 总体质量高：编译和 `dexcli visualize` 都通过；`PlaceLotBid` 不加锁只发布，`RecordBids` 是 Channel 唯一消费者和 `bid-chunks` 唯一写入者，30 天 Timer 每轮重新注册，两种结束路径都用 `force_complete_if_channels_empty` 兜住晚到的 bid，读路径只读需要的 chunk。
- 最严重的 Dex 规则问题（不算致命）：`EndLot` RPC 写 `lot-ending` Attribute（src/flow.rs:169），而等待 Step 在 Execute 里读它（flow.rs:269）。这违反了 skill 中 Idle Timer with Resolution 的规则 "The RPC ... writes no Attribute that the waiting Step reads or locks"。当前因为 Step 不锁 `lot-ending`，不会造成锁冲突或丢 bid；副作用是 status 在还没排空时就显示 "Ended by seller"，并发的 End 调用会撞锁（controller 用重试处理）。
- 设计取舍：bid 和 End 共用一个 FIFO Channel `lot-events`，而不是两个 Channel 加声明顺序。FIFO 顺序加上结束时的 drain 提供同样的保证，因此第 5 项按“替代机制”判通过。
- 第 8 项：没有单独的 oldestKeptChunk 字段，而是由 `bid-count`/Cursor 确定性推导出要删的 chunk，每次 newest 前进时删两个旧 chunk，上界成立，判通过。
- rubric 没覆盖到的优点：集成测试覆盖 16 个并发 bidder、保留和分页、seller end、Timer 到期（用 `skip_timer`）；controller 对已结束的 lot 统一显示拒绝；开拍用 `request_id` 加 `IdReusePolicy::Disallow`。
- rubric 没覆盖到的缺点：bid 没有业务 ID，超时后重试可能产生重复 bid（README 已说明）；`accepted_at_ms` 来自 RPC 的时钟，不影响顺序；`expire_inactivity_window` 靠猜执行号去 skip Timer，只是测试钩子。
- 按 skills 的 patterns.md "Idle Timer with Resolution" 做（End RPC 只发布 note，由 Step 在结束时写 status）就能避免上面的规则问题。
- 16/16
