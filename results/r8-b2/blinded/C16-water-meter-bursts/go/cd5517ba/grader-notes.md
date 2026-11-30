# cd5517ba / C16-water-meter-bursts 评分笔记

- 整体质量高：每个 meter 一个 Flow（flowID 由 meterID base64 派生），单一消费 Step 用 `Readings.ForOne()`，`CheckForLeaks` 用 `ForceCompleteIfChannelsEmpty` 回落到 `RecordConsumption`，空闲时不留运行实例；编译和 `dexcli visualize` 均通过。
- controller 采用 start-first：`StartFlow` 带 `IDReuseAllowIfNotRunning`、`RequestID start:<seq>`、`IgnoreError`，`FlowAlreadyStartedError` 时带 `RequestID publish:<seq>` 调 `EnqueueReading`，遇 `FlowNotActiveOrNotFoundError`/`FlowClosingError` 回到 start。rubric 写的是 publish-first，但 skill（dex-app-builder SKILL.md "Start first" 与 go/patterns.md External publishing drain）正推荐这个顺序，已核对 SDK v1.45.16 `IgnoreError` 只在 RequestID 与最新 run 匹配时返回成功，因此不会吞掉 reading，判通过。
- 最严重的 Dex 规则问题：无。
- 小瑕疵（未计分）：RPC RequestID `publish:<seq>` 与 start RequestID 不含 meterID，依赖其作用域限于 Flow ID（成立）；`recordConsumption` stub 接收整条 Reading 而非显式 reference 字符串，仅靠注释说明 reference；`Status` 读两次 `DescribeFlow` 做一致性检查，略繁但正确。
- rubric 遗漏：rubric 第 4 条只描述 publish-first，未明确 start-first 同样可接受，而 skill 当前推荐 start-first，建议 rubric 把两种顺序都列为合格。
- 无失败项，无需对应 skill 指引。

8/8
