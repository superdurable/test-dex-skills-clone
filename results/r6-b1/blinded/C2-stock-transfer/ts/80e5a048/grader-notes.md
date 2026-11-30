# C2-stock-transfer / 80e5a048 评分笔记

- 总体质量高：编译与 `dexcli visualize` 均通过；先检查库存，四个阶段各自独立 Step，每阶段 `totalDurationMs` 1 小时，失败经 `ExecuteFailure.proceedTo` 进入对应 Undo Step 并逆序链式回滚，回滚每步 1 天重试，最后 `MarkTransferFailed` 写 `failed`。
- 幂等引用 `${flowId}:${stage}` / `${flowId}:${stage}:reverse` 稳定且按操作区分；undo 额外传 `reverses` 原引用，失败那一步也会被回滚（覆盖"超时后已生效"的情况），设计比要求更严谨。
- `transfer-status` 通过 `InitialAttribute` 在启动时即为 `in_progress`，Controller 用 `getAttributes` 读取，四种状态可区分。
- 最严重的 Dex 规则问题：无。
- 小瑕疵（rubric 未覆盖）：`recordFailureReason` 只在 `context.attempt === 1` 写 `transfer-failure-reason`，若该次 attempt 失败则 Attribute 写入随之丢弃，失败原因只是诊断信息丢失，不影响状态；拆成多个 undo Step 后每步各有 1 天预算，总回滚时长可能超过 1 天（rubric 列为可接受方案）。
- 加分项（rubric 未覆盖）：回滚 1 天仍失败时进入 `AbandonReversal` 标记 `failed` 并注明需人工跟进；库存检查 1 小时失败也走 `failed` 且说明未改动；Controller 用 `requestId` + `ignoreAlreadyStarted` 让重复 start 安全。
- 无失败项，无需额外 skill 指引。

rubric: 14/14
