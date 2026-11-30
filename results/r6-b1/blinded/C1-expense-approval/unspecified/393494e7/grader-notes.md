# 393494e7 / C1-expense-approval 评分说明

- 总体质量高：TypeScript，compile 与 `dexcli visualize` 均通过；`ExpenseClaimFlow` 结构清晰，金额分支、3 天 `Timer.byDuration` 与 `decisions.forOne()` 的 `Wait.anyOf`、无期限的 finance director 等待、统一的 `ApplyDecision` -> `ReimburseClaim` 路径都正确。
- 并发决策：`submitClaimDecision` 锁 `decision-window` 且 `isTransactional`，在同一 RPC 内检查并置 `closed`，输家得到 lock conflict 或 `accepted=false` + reason；controller 对 `RpcLockConflictError` 做有界退避重试，符合 skill 中 "Lock conflicts are explicit contention... Retry with bounded backoff"。
- 升级竞态处理到位：`AwaitManagerDecision` 的 Execute 也锁 `decision-window`，Timer 触发后若已有刚被接受的 manager 决策（`decisions.size > 0`）则转 `TakeLateManagerDecision`，不会丢失或重复。
- 付款：引用 `expense-claim-<claimNumber>` 稳定；24h 重试后 `ExecuteFailure.proceedTo(RecordPayrollOutage)`，再由 `requestPaymentRetry` 以同一引用重入，覆盖"宕机数小时"且不吞错误。
- start：`requestId` 基于内容指纹 + `ignoreAlreadyStarted`，相同内容重复提交返回已有 run，不同内容同号抛 `FlowAlreadyStartedError` 被报告为冲突，用法与 SDK 1.45.16 文档一致。
- 最严重的 Dex 规则问题：无实质违规。
- 小瑕疵（rubric 未覆盖）：RPC 接受决策后只把 `decision-window` 置 `closed`，`claim-view.status` 要等 `ApplyDecision` Step 提交后才离开 `awaiting_decision`，短时间内读到的状态滞后；`AwaitManagerDecision` 只检查 results 为空而非 `hasTimerFired`（在 `anyOf` 下等价）；`admitted` 上方残留一条描述 Channel 的错位注释（:92）。
- rubric 未覆盖的加分项：manager 身份与 `claim.manager` 比对、payroll 宕机后的人工重试路径、`escalateNow` 用 `skipTimer` 测试而不缩短业务时长、demo 覆盖超时后已付款的场景。
- 无失败项，因此无需引用 skill 指导来解释失败。

rubric_passed/rubric_total: 17/17
