# f4e90af0 / C2-stock-transfer 评分说明

- 总体质量高：四个 stage 各一个 Step，按顺序 goTo；每个 stage 的 `totalDuration` 为 1 小时，失败路由到 `BeginRollback`；回滚 Step 的重试预算为 1 天，结束时调用 `forceFail`；`transfer-state` Attribute 区分四种状态；controller 用 `stock-transfer-<id>` 启动，并用 `getAttributes` 读状态。compile 和 visualize 都通过。
- 最严重的 Dex 规则问题（item 13 不通过）：`requireTimeRemaining` 用 `Instant.now()` 与 `getFirstAttemptAt()+budget` 比较。`ReverseWarehouseChanges` 在循环里每个 undo 之前都调用它（`StockTransferFlow.java:239`）。一次在预算内开始的 attempt 会在两个 undo 之间被截断，这时状态记成 `Rollback.INCOMPLETE`，库存和账本可能留在被改动的状态。按重试预算本来可以让这次 attempt 跑完。
- forward stage 的同一个 guard 只在 attempt 开始时检查，锚点是 Dex 给的首次 attempt 时间，截止时间相同，结果等价，只在这里记一笔，不扣分。
- 亮点：undo 定义成按原 reference 做条件回滚，未执行的操作则 seal，因此 "超时但已生效" 的 stage 也会被撤销，晚到的原请求也不会再生效。回滚中某个 undo 失败时先继续尝试其余 undo，再抛错重试。stock check 的重试耗尽后走 `RecordStockCheckFailure`，不做任何写入。
- 小问题（rubric 未覆盖）：回滚期间状态保持 `IN_PROGRESS`，staff 要看 `rollback` 字段才知道正在回滚；`executeMethodTimeout` 和 `heartbeatTimeout` 都是 10 秒，对一次包含四个 undo 的回滚 attempt 偏紧。controller 用 SHA-256 requestId 加 `ignoreAlreadyStarted` 对重复 start 去重，超出需求但正确。
- 可以避免失败的 skill 指引：`dex-app-builder/references/core/step.md:156` 写明 "Keep trying for up to X" 就是 retry total duration 加 failure route，"the Step computes no deadline or budget guard of its own"。照做就不会写出 `requireTimeRemaining`。
- rubric_passed/rubric_total: 13/14
