# 96476ac7 评分笔记

- 整体质量低：设计偏离 Dex 的 inbound event loop。PlaceBid 和 EndAuction 都锁住 `STATE` 并在 RPC 里读改写整段出价历史，没有 Channel，也没有消费 Step。
- 最严重的 Dex 规则违规：出价 RPC 加 Attribute 锁并追加历史，并发出价会收到 lock conflict（控制器只能循环重试），违反“有效出价不能因并发被拒”。另外 `wait_for` 调用 `SystemTime::now()` 计算 Timer，违反 WaitFor 必须确定、可重复执行的规则。
- 30 天无出价用 last_activity 时间戳和时钟比较，而不是每次出价 loop 回同一个 Step 重新注册 Timer。
- 历史是单个 Attribute 里 2,000 条的滚动窗口，每次出价重写整个值，每次读一页也加载全部 2,000 条。
- 能拿分的点：输入校验、由 lot 派生的 Flow ID 和 ignore_already_started、通过 Client RPC 读写、结束状态带备注。
- rubric 未覆盖的点：Step 缺少 `dex:group` / `dex:explanation` 指令；`request_id` 要调用方提供。
- 如果遵循 skill 的 Inbound event loop（RPC 只 publish，Step 唯一写者，AnyOf + Timer + 自 loop，ForceCompleteIfChannelsEmpty）和 Sequentially chunked AttributeMap（定宽归档 key，只 load `current`），第 2、3、5、6、7、9、14、15 项都可以避免。

8/16
