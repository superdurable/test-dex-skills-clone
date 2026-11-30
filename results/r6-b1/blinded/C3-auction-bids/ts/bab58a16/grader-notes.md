# bab58a16 / C3-auction-bids 评分笔记

- 整体：结构清晰，单 Step 消费 bidQueue，50 条一块的 AttributeMap 加 current 实例，按 count 推算保留窗口并删除旧块；controller 用 Client 读 Attribute 和 AttributeMap 分页，start 带 ignoreAlreadyStarted。编译和 visualize 都通过（visualize 有一个 start_input_unresolved 警告）。
- 最严重的 Dex 规则问题：`placeBid` 声明 `lockAttributes: [auctionState.lock()]`，并且在 RPC 里读改写 `auctionState.lastBidAt`（src/auction.ts:66-67,79）；`AwaitAuction` 的 execute 也锁同一个 Attribute。并发出价会互相 lock conflict，只能靠 controller 的重试循环（controller.ts:14-18）掩盖，违反"不能因为别人同时出价而拒绝"的要求（item 2）。
- 30 天无人出价改用 `lastBidAt + 30d - Date.now()` 算 Timer 时长（src/auction.ts:22-23），是 rubric 明确判 fail 的"最后出价时间对比时钟"做法；waitFor 依赖墙上时钟，重试时结果不同（item 6、15）。正确做法是每次 goTo 回自己时注册固定 30 天的 Timer。
- item 5 按替代机制给过：没用 ForceCompleteIfChannelsEmpty，而是 endAuction 在同一把锁下把 phase 改为 closing，之后的出价被拒，等价地保证结束前接受的出价都会被记录；但这个设计本身依赖了 item 2 的锁。
- item 8 没有单独的"最旧块"状态字段，按 count 推算，判为等价通过。
- rubric 没覆盖的好处：读分页时比对前后 count 处理并发滚块；集成测试用 skipTimer 测超时路径。
- rubric 没覆盖的问题：保留窗口外最旧的部分块最多残留 49 条不可读出价；整个 Flow 依赖 worker 时钟同步（README 自己承认）。
- 可避免失败的 skill 指引：core/patterns.md:588 和 core/step.md:71-72（AnyOf 中声明顺序决定先处理出价，消费非贪婪，可以不加锁）；inbound event loop 要求出价 RPC 只 publish、不锁不写；"每次回到同一 Step 都会注册新 Timer"可直接实现无活动超时；typescript/primitives.md:110-114（不要用 Date.now() 推导确定性值）。
- 13/16
