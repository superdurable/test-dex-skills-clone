# C3-auction-bids / 4f082382 评分说明

- 整体质量较高：编译和 `dexcli visualize` 都通过；`PlaceBid` 不加锁、先校验再 publish；唯一的 Step `CollectBids` 用 `at_least(1)` 按 Channel 顺序消费，序号来自 `bid-count`；每轮重新注册 30 天 Timer；两种结束都用 `force_complete_if_channels_empty` 兜底，不会丢 bid。
- 最严重的 Dex 规则问题：`CollectBids` 的 `options` 用了 `execute_load_attribute_map(&BID_CHUNKS)`（lot.rs:185），每次 execute 都加载整个 AttributeMap（最多约 2,050 条 bid），删旧 chunk 时还要扫 `all_instance_keys`。分块只省下了写入，读取开销没省，第 7 项因此不通过。
- 替代设计按等价保证判通过：bid 和 close 走同一个有序 Channel（第 4、5 项）；用 channel 结果为空推断 Timer 已触发，代替 `HasTimerFired`（第 6 项）；最旧保留的 chunk 由 `bid-count` 推算，没有单独的状态字段（第 8 项）。
- rubric 没覆盖到的好处：Timer 触发结束 unsold 时也用了 `force_complete_if_channels_empty`，和 Timer 抢跑的 bid 不会丢；controller 遇到 `ResourceExhausted`（Channel 积压满）会退避重试，不拒绝合法 bid；bid 和 close 都带 request_id，重试幂等。
- rubric 没覆盖到的问题：分页 token 是相对最新 bid 的页号，翻页过程中有新 bid 进来，页窗口会整体平移，读者可能看到重复或漏看。用 chunk 序号做 token 才稳定。`close` 的 request_id 用进程号加计数生成，跨进程重试时不能保证只生效一次。
- `PlaceBid` 读不加锁的 `seller-end`，再加上快照可能过期，close 之后仍可能接受个别 bid（README 写明了这点），这些 bid 会被 drain 记录下来，不违反需求。
- 能避免第 7 项失败的 skill 指引：sequentially chunked AttributeMap 模式里的做法，即 execute 只加载固定的 `current` instance（`execute_load_attribute_map_instance`），chunk 写满后再归档到按序号命名的 key，同时在状态里记 `oldestKeptChunk`，直接按序号删除，不用加载全部 key。

rubric_passed/rubric_total = 15/16
