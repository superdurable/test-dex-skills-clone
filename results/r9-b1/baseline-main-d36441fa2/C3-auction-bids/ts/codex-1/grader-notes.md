# C3-auction-bids / 7723bea2 评分笔记

- 总体质量高：compile 与 `dexcli visualize` 均通过。`RecordBids` 是 inbound event loop 的唯一消费者和唯一写者，`placeBid` 无锁、先校验后 publish，`AnyOf(bids, sellerClose, Timer(30d))` 声明顺序正确，两个结束 Step 都用 `forceCompleteIfChannelsEmpty` 并回到 `RecordBids` 排空。
- 分块与保留：`bidChunks` 只加载 `current` 实例，满 50 条按 chunk index 归档，并按 `recordedCount` 推导出最旧保留块后删除旧块；没有显式 `oldestKeptChunk` 字段，但由单调计数确定性推导，等价，判 pass。
- 读取路径：Controller 用一次 `getAttributes` 快照读 `recordedCount` 加最多两个块，newest first，`before` 游标，过期返回 410，并处理快照之间的竞争。
- 状态：`describeFlow` 的运行状态加 `lastCloseAttempt`（卖家备注或 inactivity/unsold），只在 completed 时采用 `lastCloseAttempt`，避免了回退后的误报。
- 最严重的 Dex 规则问题：无。`placeBid` 在快照中读 `sellerEnding` 而不加锁，与 `endAuction` 存在竞态，但 README 已说明，且 `CloseBySeller` 的原子空检查会把竞态中被接受的 bid 记入，符合 rpc.md 的快照语义。
- rubric 未覆盖的优点：卖家身份校验（`auctionSeller` 由 StartFlow 初始 Attribute 写入）、bid/end 的 idempotency key 映射为 RPC requestId、对 RpcLockConflict 和 UNAVAILABLE 的有界退避重试、`CloseForInactivity` 也对 bid 和 sellerClose 做排空检查（timer 优先被选中时不会丢 bid）。
- rubric 未覆盖的小问题：卖家请求结束后新 bid 被拒（`auction_closing`），属于业务选择；`dex-dev.yaml` 设置 `maxChannelMessages: 10000`，极端突发下 publish 可能被拒，与“有效 bid 不因并发被拒”略有张力，但属于服务端上限，不扣分。
- `placeBid` 设 `isTransactional: true` 并非必要，但不引入锁冲突，只要求 run 处于活动状态，Controller 已处理 not-active 错误。
- 无失败项，无需指向额外 skill 指引；若要改进，可按 patterns.md 的 sequentially chunked AttributeMap 写法显式保存 `oldestKeptChunk`，可读性更好。

16/16
