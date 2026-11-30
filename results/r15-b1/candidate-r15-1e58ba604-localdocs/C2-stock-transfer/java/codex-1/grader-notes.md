# 44673ca7 / C2-stock-transfer 评分笔记

- 整体质量高：Java `TransferFlow` 用一个 stock check Step 加四个 stage Step，每个都有独立的 1 小时 `executeRetry` 和 `onExecuteFailureProceedTo(ReverseTransfer)`；reversal 用 1 天重试，结束时 `forceFail`。compile 和 visualize 都通过。
- 调用的是真实的 provided warehouse service（`WarehouseClient.java`），没有自写 stand-in；`services-summary.json` 里 `applied_more_than_once` 和 `several_references` 都为空，日志能看到 timeout_after_apply 之后的 duplicate 被正确吸收。
- reference 由 Flow ID（调用方给的 transfer UUID）加 stage 名组成，reversal 用 `<original>:reverse`，跨 attempt 和 Worker 重启都稳定，每个操作各不相同。
- reversal 从失败的 stage 倒序撤到第一个 stage，包含失败 stage 本身（应对 timeout_after_apply，未 apply 时服务端是 no-op），不撤后续 stage，比 reference 的"全部 undo"更精确。
- 没有发现 Dex 规则违规。
- 值得一提：`ReverseTransfer.waitFor` 写 Attribute，并设了固定 15 秒的 "warehouse-settle" Timer，让被取消的在途请求先结束。这个 Timer 不由时钟计算，不改变截止时间，结果等价。skill 允许 WaitFor 写 Attribute。
- stock check 重试耗尽时走 `RecordCheckFailure`，标为 failed 而不是 refused，语义合理；reversal 一天仍失败时走 `RecordReversalFailure`，标出 `reversal: unconfirmed`，staff 能看出撤回没有确认。rubric 没有考察这两条额外的失败路径，属于加分项。
- Controller 用 `requestId`（输入的 SHA-256）+ `IdReusePolicy.DISALLOW` + `ignoreAlreadyStarted` 让重复的 start 去重，输入不同时返回 409，超出 rubric 的要求。
- rubric 没考察的小问题：`State` 用 `in_progress` 而不是题目里的 "in progress"，只是写法不同；`.work/accelerated` 下有一份测试用的副本，不影响评分。
- 没有失败项，所以没有需要对应的 skill 指引。

14/14
