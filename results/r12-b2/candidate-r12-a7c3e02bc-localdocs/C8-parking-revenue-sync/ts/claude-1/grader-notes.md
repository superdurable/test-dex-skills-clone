# C8-parking-revenue-sync / b5a11c7d 评分笔记

- 整体质量较高：一个 `ParkingSyncFlow` 每份协议，`WaitForNextExport` 用 `Wait.anyOf(Timer 6h, skipNext, runNow)`，触发后 `goToMany(RunExport, WaitForNextExport(n+1))` 保证节奏不受慢 export 影响；最后一次 export、计划内跳过、操作员跳过都用 `gracefulComplete`，未决的操作员等待会挡住结束。
- 账本 reference 为 `${flowId}:export-${n}`，稳定；失败路由 `ExecuteFailure.proceedTo(RecordExportFailure)` 用 `context.recoveryError` 记录原因；`ChannelMap` 按 export 编号分 key，单个 export 的决策互不干扰。
- 最严重的 Dex 规则问题（item 8）：`retryExport`/`skipFailedExport` 只在未加锁的快照里检查 `state === "failed"` 就 publish，不在同一 commit 内认领该条目（无 `lockAttributes`、不改状态）。retry 和 skip 同时发会都返回 accepted；等待消费第一条后到达的消息会留在 `export-decisions/<n>`，决定这次 export 下一次失败的去向。
- item 6 失败：`executeRetry: { maximumAttempts: 3 }` 没设 `totalDurationMs`，SDK 1.45.16 默认 4 小时，单次 attempt 最长约 2h15m，第三次重试到不了。
- `atLeast(1)` 会一次消费所有已排队的决策，减轻了部分残留消息问题，但不能覆盖 wait 完成后、execute 提交前到达的消息。
- rubric 未覆盖的好点：方法超时和 heartbeat 超时都按 2h15m 设置；controller 处理 `FlowNotActiveOrNotFoundError`/`FlowClosingError`；start 带 requestId 和 `ignoreAlreadyStarted`，可重放。
- rubric 未覆盖的小问题：`WaitForNextExport.execute` 用 `Date.now()` 作为窗口终点，虽已写进 job 输入、重试复用，但计划内跳过时窗口起点沿用旧值，`run-now` 后下一个窗口从 `Date.now()` 起算，问题不大；`getStatus` 未标记为只读 RPC。
- 可避免失败的 skill 指引：item 6 对应 `references/core/step.md` Time bounds 一节（"Check the default retry total duration against the method timeout ... size it at about maximum attempts times the method timeout, plus the backoff"）；item 8 对应 `references/core/rpc.md` 的精确 AttributeMap instance lock/load 和 `attribute.md` 的 instance lock 规则，但 `patterns.md` 的 Manual recovery 骨架本身没写"决策 RPC 要加锁认领"，skill 在这里指引偏弱。

10/12
