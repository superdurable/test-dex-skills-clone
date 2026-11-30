整体质量高：单个等待 Step `RecordBids` 是 `commands` Channel 唯一消费者和 bid 历史唯一写入者，`placeBid` 无锁只校验和 publish，`AnyOf(commands, Timer 30 天)` 每轮重新注册，50 条一块的 `bid-chunks` AttributeMap 只加载 `current`，归档时删除第 40 块之前的旧块；compile 与 `dexcli visualize` 均通过。
与参考不同的设计：bid 和 end 共用一个 FIFO Channel，end RPC 另写 `closure` Attribute；FIFO 顺序加 `forceCompleteIfChannelsEmpty` 排空，与"bid Channel 先声明 + 排空"保证等价，按评分规则 2 判通过。
Timer 路径也用 `forceCompleteIfChannelsEmpty(commands)`，比参考的 `gracefulComplete` 更稳。依据 skills `core/step.md`，AnyOf 只有胜出分支消费消息，所以计时器胜出时不会丢 bid。
最严重的问题（不算违反 Dex 规则，属次要）：状态读取靠 RPC 写入的 `closure` 加 `describeFlow`，seller 一提交结束请求就显示 ended-by-seller，此时 Step 可能还在排空队列；run 失败或被停止时状态显示为 open（controller.ts:111）。没有显式的 lot 状态 Attribute。
保留规则没有单独的"最旧保留块"状态字段，而是从 `nextSeq` 推算（controller.ts:125-126），结果确定，判通过；删除对 index<40 会写一次不存在 key（如 `0000000-40`）的删除，无害但多余。
rubric 没覆盖、做得好的地方：控制器的 `getBids` 在同一次 `getAttributes` 里重读 `nextSeq` 校验页面一致；`openLot` 传稳定 `requestId`；`endAuction` 遇到 `RpcLockConflictError` 有上限地重试；测试覆盖 200 个并发 bid。
rubric 没覆盖、可以改进的地方：`placeBid` 无锁读取 `closure` 来拒绝结束后的 bid，有竞态（与 end 并发的 bid 可能仍被记录，结果可接受）；Channel 积压上限（README 写 1000）会让突发 bid 被拒，参考设计也有同样限制。
若遵循 skills `core/rpc.md`"A read-only RPC returns application state. It does not add a terminal status that the application did not persist"的思路，由结束 Step 写一个状态 Attribute（open/ended-by-seller/unsold），就能避免上面的状态推断问题。
16/16
