# C3-auction-bids / 974c4252 评分备注

- 整体：编译和 `dexcli visualize` 都通过。分块 AttributeMap、保留 2,000 条的裁剪、Client 分页读、单写者记录、结束时排空都做得扎实，验证日志也齐全。但入口设计偏离 inbound event loop：出价 RPC 持有 `admission` 锁，并在 RPC 里分配序号、推进截止时间。
- 最严重的 Dex 规则问题（item 2）：`PLACE_BID.lock(ADMISSION.lock())` 加上对 `accepted/deadline_ms` 的 read-modify-write（`src/auction.rs:115,128-151`）。并发出价会拿到 `RpcLockConflict`，controller 只能重试（`main.rs:240`）。另外 `BidQueueFull` 会拒绝合法出价，`ExpireAuction` 持锁执行时同样会挡住出价。
- item 6 失败：30 天不是 Timer 直接表达的，而是用存储的 `deadline_ms`（起点取自 client 时钟，`Admission::new`）减去 `now_ms()` 算出 Timer 时长。RPC 里的 `check_ending` 还会用 `now >= deadline_ms` 的时钟比较直接判定流拍。这两种做法都是 rubric 明确列出的失败条件。
- item 3、5 按等价机制判通过：消费 Step 和写入 Step 拆成 `AwaitBids -> RecordBids -> AwaitBids` 单线程循环，批次作为持久 Step input 传递；结束时不用 `ForceCompleteIfChannelsEmpty`，而是在 `recorded == accepted` 时才完成，否则回到等待 bids，效果等价。
- rubric 没覆盖的问题：Timer 的 generation 校验（`ExpireAuction`）和 RPC 端的时钟封盘，让流拍逻辑有两条路径，难以推理。controller 先在本地预检出价，非法出价通常到不了 Flow，Flow 端的拒绝路径少有人走。好的方面：request ID 去重、`IdReusePolicy::Disallow`、积压上限，以及读页时重新取水位线来处理并发裁剪。
- 可以避免失败的 skill 指引：`references/core/patterns.md` 的 inbound event loop 一节写明 RPC 只校验并 publish，不写 Step 会读或加锁的 Attribute（如计数器），这样并发 RPC 不会撞锁（:680），照做可避免 item 2；`SKILL.md:252` 的 Idle Timer 规则是 `AnyOf(Timer(window), activity Channel)`，有活动就回到同一 Step，拿到一个新的 Timer，照做可避免 item 6。序号应由消费 Step 从 Flow 状态分配。
- rubric_passed/rubric_total: 14/16
