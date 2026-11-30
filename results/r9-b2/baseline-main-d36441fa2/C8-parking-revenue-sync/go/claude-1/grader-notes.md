# cd3b89e6 / C8-parking-revenue-sync 评分笔记

- 整体质量高：一个 Flow 一份协议，`awaitSchedule` 用 `AnyOf(Timer(6h), TriggerNow, SkipNext)`，到点后 `GoToMany(sumTakings, awaitSchedule(n+1))`，导出不拖慢节奏；最后一笔用 `GracefulComplete`，等所有待决的失败导出处理完才结束。
- 账本 reference 为 `<flowID>/export-<n>`，导出窗口和金额在排期时固定在 Step input 里，重试和人工重试都记同一笔。重试策略 3 次，`TotalDuration` 为 6h10m，足够三次 2 小时的尝试。
- 人工恢复：`OperatorDecisions` ChannelMap 按导出编号分 key；`ResolveFailedExport` 在 exact instance lock+load 下检查 `State==failed` 且没有 `QueuedDecision`，然后同一 commit 写入并 publish，每次失败只接受一个决定，不会留下多余消息。
- 最严重的 Dex 规则问题（轻微）：`export-records` 被 RPC（加锁的 read-modify-write）和多个 Step（不加锁的整条覆盖写）同时写，没有声明 `WritesRequireAttributeLock`，visualize 给出 `lock_requirement_not_declared` warning。按当前的因果顺序不会丢更新（RPC 只在该导出正在等决定时才写），但依赖的是隐含顺序。skill attribute.md 说"锁是协作式的，每个需要串行化的 writer 都声明同一把锁"。
- rubric 没覆盖的问题：`TriggerNextExport`/`SkipNextExport` 只在不加锁的 snapshot 里检查 Channel size；两个请求同时到达时可能都 publish，多出的消息会让下一次等待立刻结束（下一笔被提前或跳过）。用 Attribute 锁或在锁内 claim 可以避免。
- rubric 没覆盖、做得好的地方：失败原因区分了 `sumTakings`/`bookExport` 和超时；启动幂等（`RequestID` + `IDReuseDisallow` + `IgnoreError`）；完成数由每笔导出各自的记录推出，不需要共享计数器锁。
- 业务假设：人工跳过某笔失败导出后，这个窗口的收入就不再自动入账（README 已说明），是否合理要由业务方确认。
- 没有失败项，所以不用为失败项指出对应的 skill 指导。

12/12
