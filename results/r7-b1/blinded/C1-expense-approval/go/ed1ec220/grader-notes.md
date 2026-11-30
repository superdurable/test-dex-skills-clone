# ed1ec220 / C1-expense-approval 评分笔记

- 整体质量高：一个 claim 一个 `ClaimFlow`，`DecideClaim` RPC 锁住 `claim-state`，检查状态并在同一次 commit 里记录决定；`awaitManagerDecision` 的 Execute 带同一个锁做升级，和 skill `patterns.md` 里 "locked Execute closes the window" 的模式一致，迟到的经理决定会得到真实的拒绝。
- 付款在 `reimburseClaim.Execute`，reference 为 `reimburse-<claimNumber>`，48h 重试预算加 `awaitPayrollRecovery` 人工恢复路径，超出 rubric 要求。
- 控制器：`StartFlow` 用 claim 号作 Flow ID，加 `RequestID` 和 `AlreadyStarted` 处理重复提交；`InvokeRPC` 对 `RPCLockConflictError` 做有界重试；`GetAttributes` 读状态。
- 最严重的 Dex 规则问题（轻微）：`dexcli visualize` 报 `lock_requirement_not_declared`：`claim-state` 由加锁的 RPC 和不加锁的 `evaluateClaim`/`reimburseClaim` 一起写。按业务时序这些写不会并发，但没有声明 `WritesRequireLock` 或给付款 Step 加锁，靠时序推理而非声明保证。
- 第 5 项：失败方得到的是 `Accepted=false` 的结构化结果而不是 Go error，但控制器把它转成 HTTP 409，调用方确实被告知，按 "second caller fails / must be told" 判通过。
- rubric 没覆盖的优点：manager 身份校验（`Decider == Claim.Manager`）、金额用整数分、`SkipTimer` 代替缩短 Timer 来做演示。
- rubric 没覆盖的不足：`GetDexSummary`/`GetDexDisplay` 返回空 map，Dex Web 视图看不到状态；所有状态挤在一个结构化 Attribute 里，任何写都要读改写整个记录。
- 若遵循 skill 的 lock 规则（声明锁需求或让所有写者共享同一把锁），visualize warning 可以消除。
- rubric_passed/rubric_total: 16/16
