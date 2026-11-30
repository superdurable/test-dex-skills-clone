# 904336e7 / C1-expense-approval 评分说明

- 整体质量高：compile 和 `dexcli visualize` 都通过；500 USD 阈值分支、3 天 `Timer.byDuration` 与 `managerDecisions.forOne()` 的 `Wait.anyOf`、财务总监无期限等待、带 `claim-phase` 锁的 transactional 决策 RPC、基于 claimNumber 的稳定 payroll reference 都正确。
- 超时检测没用 `hasTimerFired`，而是"没有消费到决策且 phase 仍是 AWAITING_MANAGER"。在 AnyOf 下语义等价，加上 phase 锁还处理了"Timer 与 RPC 同时到达"的竞态（回到同一个 Step 再取已排队的决策），与参考设计一致。
- 最严重的 Dex 规则问题：`ReimburseClaim`（src/expense-claim-flow.ts:174）在 Execute 锁住 `claim-phase` 时调用远程 payroll，retry 预算长达 24h。skill 明确要求"Do no remote I/O while holding locks"、锁会贯穿 retry backoff、"Keep lock scope narrow and the retry budget bounded"（references/core/step.md:140、attribute.md:48）。payroll 停机期间，所有声明该锁的 RPC 都会持续 lock conflict。这里碰巧不破坏业务（那时 phase 已是 APPROVED，controller 重试 5 次后报 ALREADY_DECIDED），所以 rubric 不扣分。
- 次要问题：加锁的 `AwaitManagerDecision.execute` 没有显式的短 retry 预算（patterns.md:668 要求）；`requestPayrollRetry` 没加锁，并发调用可能在 Channel 里留下多余消息。
- 加分点：Flow 内校验 actor 身份；payroll 长时间停机后有 `ExecuteFailure.proceedTo` 加人工重试的兜底路径；`startFlow` 使用 requestId + ignoreAlreadyStarted，同一 claimNumber 换了数据时报 CONFLICT；用 `skipTimer` 测试，没有缩短真实时长。
- rubric 漏掉的点：没有检查 Execute 锁是否覆盖远程调用或长 retry；也没有检查加锁的等待 Step 是否设置了短 retry 预算。
- 如果遵守 attribute.md 的"Keep lock scope narrow"，把 PAID 状态的写入放到一个不调用外部服务的短 Step 里（或者干脆不在 ReimburseClaim 上加锁），就能避免上面那个主要问题。

rubric: 16/16
