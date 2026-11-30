# C3-auction-bids / cc45ad8c 评分笔记

- 整体质量较高：单一等待 Step `AwaitAuction` 消费 `commands` Channel，50 条一块写入 AttributeMap `bid-chunks`，只加载 `current`，保留 2,000 条并删除过期整块；30 天 Timer 每次 `goTo` 自身重新注册；controller 用 Client 读分页和状态，分页游标过期时报清晰错误。compile 和 visualize 都通过（仅 `start_input_unresolved` 警告）。
- 最严重的 Dex 规则问题：`placeBid` 声明了 `lockAttributes: [status.lock()]`（`src/auction.ts:68`），Execute 也锁 `status`（`:19`）。并发出价之间、以及出价与 Step 执行之间都会得到 `RpcLockConflictError`，违背"有效出价不能因别人同时出价被拒"。controller 用无上限、带 `Math.random` 抖动的重试（`src/controller.ts:13-18`）掩盖，高并发下可能长时间重试。第 2 项因此 fail。
- 第 5 项按替代机制判 pass：出价和结束放进同一个 FIFO Channel，结束 RPC 在同一锁下置 `closing`，之后的出价被拒，之前接受的出价都排在 end 命令前面先被记录。保证成立，但代价正是第 2 项的锁。
- rubric 未覆盖的点：(好) 用 `requestId` 让 RPC 重试幂等，读页时前后两次读 `counts` 校验快照一致；Timer 触发时若队列非空或处于 `closing` 则回到等待，不会误判 unsold。(坏) 闲置 30 天从"处理出价"而非"接受出价"开始计时，README 已说明；`gracefulComplete` 而非 `ForceCompleteIfChannelsEmpty`，依赖锁保证结束后没有新出价。
- 可避免失败的 skill 指引：`dex-app-builder/SKILL.md` "Frequent concurrent appenders go through a Channel" 与 "Locks cover short commits only"。按参考设计，出价 RPC 不加锁、只 publish；结束请求走独立 Channel，`AnyOf` 中出价 Condition 声明在前，结束 Step 用 `ForceCompleteIfChannelsEmpty` 排空出价，就无需在出价路径加锁。

15/16
