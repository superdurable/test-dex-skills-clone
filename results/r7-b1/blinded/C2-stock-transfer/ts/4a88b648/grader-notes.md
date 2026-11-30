# C2-stock-transfer / 4a88b648 评分笔记

- 总体质量高：TypeScript 解答把检查库存、四个阶段、回滚分别放在独立 Step，每个阶段 `executeRetry.totalDurationMs` 为 1 小时，`ExecuteFailure.proceedTo(ReverseTransfer)` 路由到 1 天重试的回滚 Step；编译与 `dexcli visualize` 均通过（2 个 warning：`start_input_unresolved`、`request` Attribute 在 Step 中未直接访问）。
- 引用设计正确：`transfer:<flowId>:<stage>` 与 `<original>:reverse`，跨重试和 Worker 重启稳定、每个操作不同；回滚从失败（不确定）阶段开始倒序撤销，并传原引用让未执行的阶段成为 no-op，与参考答案思路一致。
- 状态用 `status` Attribute（`in_progress` 通过 `InitialAttribute` 在启动时原子写入），refused 与 failed 可区分；controller 用调用方提供的 transfer ID 作 Flow ID，`requestId` 为请求哈希，`getAttributes` 读同一 ID。
- 最严重的 Dex 规则问题：无。
- 小瑕疵（rubric 未覆盖）：`CheckStock` 重试 1 小时仍失败时进入 `StockCheckFailed`，写入 `{failed, recovery: "reversed"}`，但其实没有任何变更需要回滚，`recovery` 字段有误导性；`request` Attribute 只为 controller 读取而保存，Step 不使用。
- rubric 未覆盖的好处：每个 Step 设了 `executeMethodTimeoutMs`/`heartbeatTimeoutMs`，并用 `context.cancellationSignal` 中止调用；README 说明了生产仓库需原子去重与 fencing，以及重试时长是调度预算而非严格截止时间；还有回滚失败的终态 `ReversalFailed`。
- 风格：`src/transfer.ts` 把多个选项和构造写在单行内，可读性一般，不影响正确性。
- 无失败项，无需额外 skill 指引。

rubric_passed/rubric_total: 14/14
