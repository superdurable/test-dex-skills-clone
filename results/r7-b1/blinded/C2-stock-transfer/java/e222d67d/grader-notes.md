# e222d67d / C2-stock-transfer 评分笔记

- 总体质量高：Java 编译和 `dexcli visualize` 均通过（仅 2 个 `start_input_unresolved` 警告，因 `TransferRequest` 在单独文件）。检查、四个 stage、各自 1 小时重试、`onExecuteFailureProceedTo` 到补偿、补偿 1 天重试结构完整。
- 设计亮点：每个 stage 失败时路由到专属 Undo Step（`UndoDispatchNote` 等），先撤销"结果不确定"的当前 stage，再逆序撤销之前的 stage；`undoIfApplied(undoRef, originalRef, ...)` 同时带原 reference，能处理"超时但已生效"的情况，比参考答案更明确。
- reference 为 `flowId + "/" + stage`，撤销有独立的 `undo-*` reference，跨重试和 Worker 重启稳定，满足不重复生效。
- 状态：`status` Attribute（`IN_PROGRESS`/`COMPLETED`/`REFUSED`/`FAILED`），启动时通过 `StartFlowOptions.addAttribute` 写入 `IN_PROGRESS`，另有 `ReversalExhausted` 记录补偿耗尽（`reversalComplete=false`），比 rubric 要求更细。
- 拒绝和失败都用 `gracefulComplete` + 状态区分，属于 rubric 列出的可接受替代。
- 控制器：`startFlow` 使用由 transferId 派生的 Flow ID，并加 `IdReusePolicy.DISALLOW`、基于输入哈希的 `requestId` 和 `ignoreAlreadyStarted`，状态读取用 `getAttributes` 同一 Flow ID。
- 最严重的 Dex 规则问题：无。小瑕疵：补偿进行中状态仍为 `IN_PROGRESS`，没有单独的 reversing 状态（题目未要求）；`Warehouse.apply` 方法名在 TS 分析器下会触发 `dynamic_resource_access`，但 Java 下无影响。
- rubric 未覆盖的好处：输入校验、start 去重、补偿耗尽的人工介入状态、`CheckStock` 重试耗尽走 `CheckFailed` 而非让 run 直接失败。
- rubric 未覆盖的风险：README 很长且偏向实现说明，非 Dex 规则问题。
- 无失败项，不需要额外的 skill 指引。

rubric_passed/rubric_total: 14/14
