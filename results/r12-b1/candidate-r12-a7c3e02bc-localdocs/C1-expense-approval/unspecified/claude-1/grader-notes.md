# 003bc59c / C1-expense-approval 评分说明

- 总体质量高：TypeScript 实现，compile 与 `dexcli visualize` 均通过。Flow 结构清晰：`ClassifyClaim` → `AwaitManager`（`AnyOf` 决策 Channel + 3 天 Timer）→ `AwaitFinanceDirector`（无 Timer）→ `PayClaim` / `CloseRejectedClaim`。
- 并发决策完全按 skill 的 "Close a reply window with an Attribute lock" 模式实现：`decideClaim` 与 `AwaitManager`/`ClassifyClaim` 的 Execute 共享 `decision-window` lock，先提交者胜，其余调用者得到 `accepted:false` 和原因；Timer 胜出但窗口已关闭时走 `RouteManagerDecision` 取走截止前已接受的经理决策，没有静默丢弃。
- 付款：reference 为 `expense-claim-${claimNumber}`，稳定；失败后 `ExecuteFailure.proceedTo(PausePayment)` 每 15 分钟用 durable Timer 重试，能覆盖数小时宕机。
- 最严重的 Dex 规则问题：无。
- rubric 未覆盖的小问题：(1) controller 允许省略 `claimNumber`，此时用 `randomUUID()` 生成，同一提交重试会产生第二个 run（调用方提供 claimNumber 时幂等，item 11 仍判 pass）；(2) `AwaitManager` 升级时 `awaiting-decider` 硬编码为 `"finance-director"` 而不是 `deps.financeDirectorId`，与 services 中的值恰好一致；(3) `PayClaim` 设置了 `heartbeatTimeoutMs` 但未显式 heartbeat，且付款无限循环没有人工介入出口，长期宕机会让 history 不断增长；(4) `decisionRequestCodec` 没有 decode 校验。
- rubric 未覆盖的优点：拒绝原因细分（`escalated`、`wrong_stage`、`not_authorized`、`already_decided`）；`initialClaimAttributes` 随 start 原子写入，提交后立即可读；状态读取做了角色可见性检查；controller 对 `RpcLockConflictError` 做有界重试后再给出真实结果。
- 无失败项，因此没有需要对应的 skill 指引。

17/17
