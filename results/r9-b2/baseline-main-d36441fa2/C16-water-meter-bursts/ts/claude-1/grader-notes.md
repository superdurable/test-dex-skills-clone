# C16 / 71d8d473 评分笔记

- 总体质量高：每个 meter 一个 Flow ID（`meter-<meterId>`），单一 Channel `incoming-readings` 只由 `AddConsumption` 用 `forOne` 消费；`CheckLeak` 做完 leak check、累加 `handled-count` 后用 `forceCompleteIfChannelsEmpty` 收尾并回到 `AddConsumption`，安静的 meter 不留任何运行中的 run。
- Controller 采用 start-first：`ALLOW_IF_NOT_RUNNING` + 每条 reading 的 `requestId` + `ignoreAlreadyStarted`，`FlowAlreadyStartedError` 时带 per-reading `requestId` 发布，`FlowNotActiveOrNotFoundError`/`FlowClosingError` 时重新 start。rubric 第 4 条写的是 publish-first，但 skill（`references/typescript/patterns.md` 的 Drain for external publishing 行）明确推荐 start-first，SDK 1.45.16 的 `ignoreAlreadyStarted` 只在 request ID 匹配时生效，保证相同，按规则 2 判通过。
- 未发现严重的 Dex 规则违反。
- rubric 未覆盖的问题（负面）：两个 Step 设置 `executeRetry: { maximumAttempts: 5 }` 并在用尽后进入 `FailMeter` 执行 `forceFail`，这会丢弃 Channel 中已被 controller 报告为 accepted 的后续 readings；服务短时故障即可造成"已接受但未处理"。默认重试或在失败路径上保留/重新排队 readings 更符合 "Every reading must be accepted"。skill `references/core/channel.md`（force close 会丢弃消息，关闭前先 drain）若被遵守可避免。
- rubric 未覆盖的问题（次要）：start-first 让 burst 中每条 reading 都先付出一次失败的 StartFlow；`MAX_ATTEMPTS` 用尽返回 `accepted:false` 交给 gateway 重发，可以接受。
- rubric 未覆盖的优点：`CheckLeak` 是 `handled-count` 唯一写入者，RPC 不写 Attribute；有 `dex:explanation` 注释；visualize 只有一个 `start_input_unresolved` warning（`Reading` 类型来自另一个文件），不影响正确性。
- 失败项：无。

8/8
