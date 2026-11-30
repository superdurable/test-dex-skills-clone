# 9886c77f / C2-stock-transfer 评分说明

- 整体质量高：Java，编译和 `dexcli visualize` 通过（仅 2 个 `start_input_unresolved` warning，因 `TransferInput` 在单独文件）。检查、四个阶段、回滚、未完成回滚各自是独立 Step，结构清晰。
- 每个阶段 Step 都有 1 小时 `totalDuration` 的 `executeRetry`，并用 `onExecuteFailureProceedTo(ReverseTransfer.class)` 路由；`ReverseTransfer` 重试 1 天，耗尽后进入 `RecordIncompleteReversal` 标记 FAILED 并提示人工修正，超出题目要求但合理。
- 回滚从失败阶段倒序到阶段 1，包括失败阶段本身（应对"已应用后超时"）；每个 undo 用 `transferId:stage:reversal` 引用，对未发生的操作为 no-op，属 reference 的设计。
- 引用由 transferId + 阶段名派生，跨重试和 Worker 重启稳定，且每个操作不同；无时钟、随机数或 attempt 编号。
- 状态：`transfer-status` Attribute 在 start 时通过 `addAttribute` 写入 IN_PROGRESS，Step 写 REFUSED/COMPLETED/FAILED；controller 用 `getAttributes` 读取，同一 Flow ID。
- 最严重的 Dex 规则问题：无。
- 一个值得注意的点：`ReverseTransfer` 依赖恢复 Step 拿到失败 Step 的 input（`in.stage()`）。SDK 1.45.2 的 `StepOptions.onExecuteFailureProceedTo` Javadoc 写的是 "receives null input"，但 server-zd（`step_results.rs`，#881 起）实际传入失败 Step 的 input，skills `core/step.md` 也这么写，所以判为正确。这是 Java SDK 文档过时，不是方案的错。
- rubric 未覆盖的优点：start 用整请求哈希作 `requestId` + `ignoreAlreadyStarted` + `DISALLOW`，重试的 start 会去重，不同请求同 ID 返回 CONFLICT；`RemoveSourceUnits` 把 `InsufficientStockException` 当永久拒绝，直接 goTo 回滚而不是空等 1 小时；`CALL_TIMEOUT` 限制单次调用。
- rubric 未覆盖的小问题：CheckStock 读库存时仓库系统不可用 1 小时后会走 `ReverseTransfer` 结束为 FAILED（不是 REFUSED），这是合理的解释；`transfer-detail` 里的文案包含库存数字，无害。
- 无失败项，因此不需要指出哪条 skill 指导能避免失败。

14/14
