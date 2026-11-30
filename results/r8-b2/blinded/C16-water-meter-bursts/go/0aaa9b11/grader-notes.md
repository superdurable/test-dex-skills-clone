# C16 0aaa9b11 评分笔记

- 整体质量高：每个 meter 一个 Flow（`meter-<id>`），Channel `readings` 只有 `receiveReading` 一个消费者，`ReceiveReading -> AddConsumption -> CheckLeak` 顺序处理，两个收尾分支都用 `ForceCompleteIfChannelsEmpty` 并回退到 `receiveReading`，compile 和 visualize 都通过。
- Controller 用 start-first 顺序（`IDReuseAllowIfNotRunning` + 每条 reading 的 `RequestID` + `IgnoreError`，`FlowAlreadyStartedError` 时带 `RequestID` 发布，`FlowNotActiveOrNotFoundError` 时重试 start）。rubric 写的是 publish-first，但 skills 的 Go patterns 表正是推荐 start-first，保证相同，判 pass。
- 去重有三层：consumption reference `meterID/seq`、RPC `RequestID`、Step 内跳过 `sequence <= last-sequence`；后者依赖“序号随到达顺序递增”的假设，README 已写明。
- 最严重的 Dex 规则问题：无硬性违规。
- rubric 没覆盖的风险：`serviceStepOptions` 把 `ExecuteRetry.MaximumAttempts` 设为 10（约 8.5 分钟），外部服务较长时间不可用时 Step 失败会让 Flow 失败，Channel 中已排队的 readings 随之丢失；Flow `Timeout` 24h（默认 Fail）同样会丢弃排队消息。更稳妥的做法是用默认重试或配置 `ExecuteFailure` 恢复 Step。
- rubric 没覆盖的小问题：start 输入不做校验，sequence 为 0 的起始 reading 会被当作重复静默跳过（RPC 会拒绝 `sequence <= 0`，两条入口不一致）；`Progress` 在 meter 从未启动过时 `DescribeFlow` 会报错。
- 额外加分点：`leaks-found` 和 `last-sequence` Attribute、`GetDexSummary`/`GetDexDisplay` 字段、demo 中每条 reading 并发重复发送以验证幂等。
- 若遵循 skills 的 `core/channel.md`（“Drain a Channel before a graceful close when its messages matter”）并考虑 Step 重试耗尽的结果，可避免上述排队消息丢失的风险。

8/8
