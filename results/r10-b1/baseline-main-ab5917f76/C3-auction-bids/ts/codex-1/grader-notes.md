# 9afb2865 / C3-auction-bids 评分笔记

- 总体质量高：bid RPC 只校验并 publish 到 Channel，无锁；单个等待 Step 是唯一消费者和唯一写入者；50 条一块的 `bidChunks` AttributeMap，只加载 `current` 实例；按 2,000 条窗口删除整块；Client 侧分页读取只读需要的块；状态用 describeFlow 加完成输出。compile 和 visualize 都通过。
- 设计差异：bid 和 close 共用一个 FIFO `commands` Channel（不是两个 Channel 加 AnyOf 声明顺序）。Channel 顺序本身保证 close 之前的 bid 先记录，加上 `FinishAuction` 的 `forceCompleteIfChannelsEmpty(commands)`，保证相同，第 5 项按替代机制判 pass。
- 最严重的 Dex 规则问题（第 6 项 fail）：`waitFor`（src/auction.ts:113-117）用 `lastBidAt + 30d - Date.now()` 计算剩余 Timer，而不是每次回到自身时直接注册新的 `Timer(30d)`。rubric 明确把“最后出价时间和时钟比较”列为 fail。更具体的后果：Timer 触发后、`FinishAuction` 做空检查之前到达的 bid 会让流程退回 `CollectAuctionActivity(null)`；这时 `lastBidAt` 还是旧值，剩余时间为 0，`Timer(0)` 立刻就绪（SDK `wait.d.ts`：zero delay is immediately ready），而 skills 说就绪的 Timer 优先于排队的 Channel（patterns.md 的 Arbitrate 一节）。于是 Collect -> Finish -> Collect 无限循环：这个 bid 永远不会被记录，拍品也永远不会结束。
- 这个缺陷 rubric 只在第 6 项覆盖；第 3 项“已接受的 bid 永不丢失”在这个竞态下实际也被破坏，但按 rubric 的结构要求判 pass，没有重复扣分。
- 次要问题：seller 已请求结束但流程还没完成时，`getStatus` 仍返回 open；`closeAuction` 在 RPC 里无锁地读改写 `sellerClosing`，并发 close 只会多 publish 一条 close，无害。`placeBid` 在 close 之后拒绝新 bid，属于合理的业务选择。
- rubric 没覆盖的优点：调用方提供 bid ID 作为 RPC requestId，重试幂等；start 用稳定的 requestId 加 `ignoreAlreadyStarted`；`seller` Attribute 校验结束请求来自卖家。
- 遵循哪条 skill 可以避免：timer.md “After each accepted activity in an inactivity window, return to a Step that creates a new Timer”，以及 patterns.md Idle Timer “the next WaitFor starts a full Timer(window)”。skills 虽然说“从存储的时间戳计算剩余窗口也可以”，但没有提醒 fallback 时时间戳过期、Timer(0) 抢先的陷阱，这一点值得在 skills 里补充。

rubric_passed/rubric_total: 15/16
