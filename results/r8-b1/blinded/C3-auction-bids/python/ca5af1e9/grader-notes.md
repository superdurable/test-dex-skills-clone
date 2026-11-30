# C3-auction-bids / ca5af1e9 评分说明

- 整体质量：较高。编译和 `dexcli visualize` 均通过（3 个 warning）。单 waiting Step 按 Channel 顺序批量消费 bid，50 条一个 chunk 存进 `BID_CHUNKS`，按 2,000 条删除旧 chunk，分页用 Client `get_attributes` 只读需要的 chunk，过期 cursor 返回明确标志，结束时用 drain Step 保证已接受的 bid 都记录。
- 最严重的 Dex 规则问题：`place_bid`（auction.py:265）声明 `lock_attributes=(ADMISSION.lock(),)`，并对 `Admission` 计数器做 read-modify-write（分配 sequence、重置 deadline）。`CheckInactivity` 也锁同一个 Attribute。并发 bid 会得到 `RpcLockConflictError`，违反「有效 bid 不能因别人同时出价被拒绝」。controller 用无上限的 jitter 重试掩盖了这一点（controller.py:80-87），而 skill 要求 bounded backoff。
- 对应的 skill 指引：`core/patterns.md` 的 inbound event loop 写明「The RPC only validates the message and publishes it to the Channel. It writes no Attribute that a Step reads or locks, such as a counter」。照做就应在 RPC 里只发布，由 Step 分配 sequence 并重置 Timer。
- 次要问题：`get_status`（auction.py:302）在应用还没持久化结束状态时，用时钟推算出 "ended/inactivity"。这违反 `core/rpc.md`「A read-only RPC ... does not add a terminal status that the application did not persist」。业务上与 bid 拒绝逻辑一致，所以没有扣分。
- 次要问题：`DrainBids` 是 bid Channel 的第二个消费者。它只在 `AwaitBids` 离开后才运行，没有并发问题。它用 `accepted_bids` 计数做 drain，没有用 `ForceCompleteIfChannelsEmpty`；这个计数正依赖上面的 RPC 锁，所以被判为等价设计。
- rubric 没覆盖到的好处：sequence 连续性检查、最高价同额先到者胜、带重启的本地冒烟验证、cursor 稳定不受新 bid 影响。
- rubric 没覆盖到的问题：`wait_for_admission` 无上限重试；controller 每个 bid 都同步等待 `RECORDED` 追上，放大了延迟；visualize 报 `lock_requirement_not_declared`，说明锁设计没有显式声明 writes_require_lock。
- rubric_passed/rubric_total: 15/16
