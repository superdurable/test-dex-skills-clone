# 4b9805b2 / C16-water-meter-bursts 评分说明

- 总体质量高：每个 meter 一个 Flow ID（`flowIdForMeter`），一个 `readings` Channel 只由 `RecordConsumption` 用 `forOne()` 消费，两次服务调用都在 Execute 里，`CheckForLeaks` 用 `forceCompleteIfChannelsEmpty` 原子关闭，fallback 回到消费 Step。compile 和 visualize 都通过。
- 准入采用 start-first（先 `startFlow`，遇 `FlowAlreadyStartedError` 再 `invokeRPCWithOptions`），和 rubric 写的 publish-first 顺序不同，但与 skill 的 external-publishing 示例一致；`ALLOW_IF_NOT_RUNNING` + 读数派生的 `requestId` + `ignoreAlreadyStarted` 齐全，RPC 遇到 `FlowClosingError`/`FlowNotActiveOrNotFoundError` 会回到 start 重试，没有吞掉 not-running 错误，所以第 4 项判为通过。
- 没有发现 Dex 规则违规。
- rubric 没覆盖的点（好的）：controller 在进程内按 meter 串行化准入，前一个失败时后面排队的也拒绝，让 gateway 按顺序重发；done count 用 `InitialAttribute` 在启动时原子设为 0；README 写清楚了重放和计数语义。
- rubric 没覆盖的点（不足）：start-first 在 50 条突发里，每条后续读数都会先产生一次失败的 StartFlow（AlreadyStarted），多了一轮往返；publish-first 在突发中更省调用。重试上限 10 次后抛给 gateway 重发，可以接受。
- start request ID `start-reading-<seq>` 不含 meterId，但匹配范围是同一 Flow ID 的最新 run，所以没问题。
- 没有失败项，不需要对应的 skill 指引。

8/8
