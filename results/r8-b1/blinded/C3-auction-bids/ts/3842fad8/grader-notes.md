# 3842fad8 · C3-auction-bids 评分说明

- 总体质量高：TypeScript 编译和 `dexcli visualize` 都通过。设计是标准的 inbound event loop：无锁 `placeBid` 只 publish，`AwaitAuctionActivity` 是唯一消费者和唯一写者，用 50 条一块的 `bidChunks` AttributeMap 存储，按 2,000 条保留删除旧块，读路径用 Client `getAttributes`。
- 和参考答案不同的地方都按等价机制给分：bid 和 close 共用一个 FIFO Channel `auctionCommands`，用 FIFO 顺序代替 AnyOf 声明顺序（第 5 项），收尾用 `forceCompleteIfChannelsEmpty` 加 drain 回退；最旧保留块由 `bidLedger.count` 推算，没有单独的字段（第 8 项）。
- 最严重的问题（第 6 项不通过）：`waitFor` 用 `lastAcceptedAt + 30d - Date.now()` 计算 Timer 时长（`src/auction.ts:163-167`），`acceptedAt` 取自 RPC 里的 `Date.now()`（235 行）。这正是 rubric 点名的失败情形"last-bid timestamp compared with the clock"，而不是每轮固定 30 天的 Timer；结果还依赖各 Worker 时钟一致。第 15 项仍然通过：`Date.now()` 不是外部调用，序号来自 `bidLedger.count`。
- rubric 没覆盖、但做得好的地方：bid 和 close 用 stable `requestId` 重试；transactional RPC 加 `sellerClosing` 标志，close 之后拒收新 bid，进行中的 bid 仍会在 drain 中记录；超时结束时如果有排队的 bid，会回到等待 Step 继续，不丢 bid；额外做了卖家身份校验。
- rubric 没覆盖的小问题：`FinishAuction` 在 fallback 之前就写了 `closingResult`，超时 fallback 后 Flow 仍在运行，但 `closingResult` 已经是 inactivity（状态读的是 `describeFlow`，对外不出错）；`closeLot` 同步 `waitForFlow` 30 秒，排队 bid 很多时可能超时报错；两个 RPC 读 `sellerClosing` 没有加锁，两个并发 close 可能都 publish，代码按"第一条 note 生效"处理，README 已写明。
- 能避免第 6 项失败的 skill 指引：`references/core/timer.md`"After each accepted activity in an inactivity window, return to a Step that creates a new Timer"，每轮直接用固定的 `Timer.byDuration(30 天)`，不需要时间戳和时钟比较。

15/16
