# C2-stock-transfer / 45569a08 评分说明

- 整体质量高：四个阶段各自一个 Step，各自 1 小时 `executeRetry.totalDurationMs`，耗尽后经 `ExecuteFailure.proceedTo(BeginRollback)` 进入 1 天预算的 `ReverseTransfer`；reference 用 `${flowId}:${stage}` 和 `:reverse` 后缀，稳定且每个操作不同；`transferState` Attribute 区分 in_progress/completed/refused/failed，并在 start 时用 `InitialAttribute` 写入初值。
- 补偿设计：逆序撤销失败阶段及之前所有阶段，`reverse` 合约要求按原 reference 定位并 fence 未生效的原操作，覆盖了"超时但已生效"的情况，比参考答案多一层 fence 说明。
- 最严重的 Dex 规则问题（item 13 不通过）：`src/transfer-flow.ts:42-49` 的 `warehouseSignal` 用 Worker 的 `Date.now()` 对比 server 的 `context.firstAttemptAt + budget`，超时就 throw，并用 `AbortSignal.timeout(remainingMs)` 截断进行中的调用。按代码注释，它拒绝了 retry policy 仍会派发的重试，属于自己再实现一遍重试预算并提前截止；Worker 与 server 时钟偏差还会让截止时间提前或推后（极端时每次 attempt 都立即失败）。这里应完全交给 retry policy；单次调用需要超时就按 skill 的写法 `context.deadline.getTime() - Date.now()` 来定。
- 相关 skill 指引：`dex-app-builder/references/typescript/primitives.md`（"size it from `context.deadline.getTime() - Date.now()`"）和 `references/core/step.md`（retry total duration 由 retry policy 负责）。照做即可避免这个问题。
- rubric 未覆盖的优点：检查库存失败耗尽也有 `RecordStockCheckFailure` 路由；回滚耗尽有 `RecordRollbackFailure` 记录 `rollback: "incomplete"`，staff 能看出需人工对账；start 带 `requestId` 和 `ignoreAlreadyStarted`，重复提交安全。
- rubric 未覆盖的小问题：`transferDetails` 只在 start 时写入、Flow 内不读（visualize 报 `unused_resource`）；`executeMethodTimeoutMs: 10_000` 加上上面的 abort 截断对慢调用略激进，但 reference 去重保证不会重复生效。
- 对象检查：compile pass，visualize pass（2 个 warning，无 error）。

rubric_passed/rubric_total: 13/14
