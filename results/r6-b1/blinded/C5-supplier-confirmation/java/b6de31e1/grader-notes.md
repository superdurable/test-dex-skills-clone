# b6de31e1 / C5-supplier-confirmation 评分笔记

- 总体质量高：一个 `AwaitSupplierAnswer` Step 用 `Wait.anyOf(confirmations, declines, cancellations, Timer)` 做 deferred choice，confirmation 声明在 decline 之前，buyer cancel 是同一 `AnyOf` 的第四个 Condition，fulfilment 在独立 Step 的 Execute 里并用 Flow ID 作幂等 key；compile 和 `dexcli visualize` 都通过。
- 最严重的 Dex 规则问题（不影响评分）：`execute` 最后一个分支（`PurchaseOrderFlow.java:57-59`）不读 `cancellations.getConditionResults` 就推断 "buyer cancel 赢了"，违反 skill "Execute asks which Condition won; it never infers the winner from an empty result"。因为只有赢的 Condition 会消费、且 Timer 已先显式检查，行为上仍正确。
- `hasTimerFired` 在 Channel 检查之后才判断，与 rubric 写的 "先检查 HasTimerFired" 顺序不同；因只有赢家消费，结果等价，判通过。
- `waitFor` 里用 `Instant.now()` 与 `context.getFlowStartedAt()` 算剩余时长再建 Timer：skill 允许"读时间来计算 schedule"，Timer 仍是 durable 的，不算 clock comparison；但这让 `waitFor` 依赖墙钟，直接 `Timer.byDuration(Duration.ofHours(48))` 更简单。
- rubric 没覆盖的问题：没有 reply window Attribute lock，Timer 赢后或另一回复已被选中后，迟到的 confirm/decline/cancel RPC 仍返回成功（README 已说明 "submit 不代表 selection"）。skill 的 "Close a reply window with an Attribute lock" 能让调用方得到 "window closed"。
- rubric 没覆盖的优点：start 使用 `IdReusePolicy.DISALLOW` + 基于内容哈希的 `requestId` 做可重放启动；outcome 同时写 Attribute 和 completion output，关闭后可读；note 做了长度校验。
- 若遵循 skill `core/timer.md` "check whether the Timer fired ... before you assume which Condition won" 与 `core/patterns.md` Deferred Choice 的 "winner = the Condition that fired"，显式检查 `cancellations` 结果即可避免上述推断。

13/13
