# 352d24f6 / C2-stock-transfer 评分笔记

- 总体质量高：start Step `CheckStock` 先查库存，四个阶段各自一个 Step，1 小时 `totalDuration` + `onExecuteFailureProceedTo(BeginReversal)`，反向 Step 1 天预算并以 `forceFail` 结束；`transfer-state` Attribute 区分四种状态；controller 用派生 Flow ID、Request ID 和 `IdReusePolicy.DISALLOW` + `ignoreAlreadyStarted` 启动，用 `getAttributes` 读状态。compile 和 visualize 都通过。
- 最严重的 Dex 规则问题（第 13 项不通过）：`requireTimeRemaining`（`WarehouseTransferFlow.java:83-91`）用 `Instant.now()` 对比 `getFirstAttemptAt()+budget`。在 `ReverseChanges` 循环内每个 undo 前都检查（:276），预算到期时会打断一个在预算内开始的 attempt，跳过剩余较早阶段的 undo，然后走 `RecordReversalExhausted`，丢弃了 retry budget 允许完成的工作。SDK 的 `RetryPolicy` 文档明确说 total duration 不结束正在运行的 attempt。
- 前向阶段（:94、:115）的同类 guard 只在 attempt 开头检查、锚定 Dex 提供的首次 attempt 时间，属于结果等价，仅记录不扣分。
- rubric 未覆盖的优点：`CheckStock` 的重试耗尽也有失败路由（`RecordStockCheckFailure`）；反向时包含失败阶段本身（覆盖"超时后已应用"），且 `reverseIfApplied` 要求阻止原操作的迟到应用；一个 undo 失败时仍尝试其余 undo。
- rubric 未覆盖的小问题：`BeginReversal`/`ReverseChanges` 依赖 Attribute 中 `stage` 字段作为失败阶段，正确但隐式；`Reversal` 子状态让员工能看到恢复是否确认，是加分项。
- 可避免失败的 skill 指引：`dex-app-builder/SKILL.md`"Fine: no extra guard needed"一节——"Keep trying for up to X needs no deadline or budget check in the Step"。照做删掉 `requireTimeRemaining` 即可通过第 13 项。

13/14
