# C3-auction-bids / ed0fca94 评分笔记

- 总体质量高：编译和 `dexcli visualize` 都通过。设计是 inbound event loop 的正确变体：`PlaceBid`/`EndLot` 只校验后 publish，不加锁；`AcceptBids` 是唯一的消费者和唯一的写者，`AnyOf(queue, Timer(30d))` 每轮重新注册 Timer，两个结束路径都用 `force_complete_if_channels_empty` 兜底。
- 与参考答案的差异：bid 和 close 放在同一个 Channel `lot-queue`（`src/lot.rs:83`）。FIFO 保证 close 之前入队的 bid 一定先记录，close 之后同一批里的 bid 也照样记录，效果不弱于“声明顺序 + drain”，因此第 4、5 项按替代机制通过。
- 保留策略：分块大小 50，块写满时删掉第 index-40 块（`lot.rs:255-257`），最老保留块由 `total_bids` 精确推出，没有单独设字段，按等价处理（第 8 项）。
- 最严重的 Dex 规则问题（轻微）：`AcceptBids` 设了 `execute_retry(maximum_attempts(10))`（`lot.rs:201`），把服务端默认（不限次数、4 小时）缩短到约 5 分钟。出现持续几分钟的故障时 Flow 会失败，已经确认给出价人的 bid 留在队列里不再被记录，和“accepted bid must never be lost”冲突。skill 的 retry 默认值说明可以避免这个问题。
- rubric 没覆盖到的弱点：分页 token 是“相对最新出价的页号偏移”（`controller.rs:186-196`），不是固定的块 token。并发出价时往回翻页会出现重复，不会漏。skill 的 Sequentially chunked AttributeMap 要求“Archive tokens are fixed-width digits at a chunk boundary”，按那条做就不会漂移。
- rubric 没覆盖到的弱点：`read_bids` 先轮询只读 RPC `CountQueuedEntries` 最多 3 秒（`controller.rs:228-236`），属于额外的读放大，不影响正确性。`dollars_to_cents` 会把 0.004 这类低于一分钱的正数舍入成 0 后拒绝，README 写了按分计价的假设。
- rubric 没覆盖到的优点：unsold 路径的空队列检查同时覆盖 bid 和 close（单 Channel），符合 skill 里“inactivity close also checks the resolution Channel”；RPC 在 close 处理后返回类型化的 `LotEnded`；controller 只对传输失败重试。
- 16/16
