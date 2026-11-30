# e28ff139 (Go) 评分笔记

- 整体质量高：每个 meter 一个 Flow（`meter-<meterID>`），`awaitReading` 唯一消费 `Readings`（`ForOne`），`addConsumption` -> `checkLeak` 两个 Step 依次调用服务，`checkLeak` 用 `ForceCompleteIfChannelsEmpty` 原子关闭并回到 `awaitReading`。
- Controller（`meter/submit.go`）与参考设计一致：先 RPC，not-running/closing 时以 `IDReuseAllowIfNotRunning` + 读数派生的 RequestID + `IgnoreError` 启动，AlreadyStarted 后再次 RPC，有轮数上限。
- 没有违反 Dex 规则的地方。RPC 只 publish；进度读取 RPC 只读；所有 Attribute 和 Channel 都已声明。
- rubric 没覆盖到的点：额外加了 `LastHandledSequence` 和 `Waiting`（待处理数）进度，也给 `readings-done` 建了索引，这些都是加分项。缺点：demo 的 `playGateway` 先调 `readProgress`，再调 `DescribeFlow`，run 关闭后 RPC 可能先报错，导致 demo 以错误退出。这不影响业务正确性。
- 失败项：无。
- 8/8
