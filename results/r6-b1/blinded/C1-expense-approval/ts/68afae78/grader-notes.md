# 68afae78 / C1-expense-approval 评分说明

- 总体质量高：compile 和 `dexcli visualize` 都通过；单一 `claim-state` Attribute 加锁的 `decide` RPC 原子地检查并记录决定，`AwaitManager` 用 `Wait.anyOf(decisions.forOne(), Timer.byDuration(3 天))`，`TakeDecision` 处理 Timer 触发后、拿锁前已被接受的决定，逻辑完整。
- 第 2 项没有调用 `hasTimerFired`，改为检查 `decisions.results(ctx)` 和 `decisions.size(ctx)`；在 `claim-state` 锁下与 hasTimerFired 等价，按替代机制判 pass。
- 最严重的 Dex 规则问题：`PayClaim.execute`（src/claim.ts:78-89）手写无限 `for(;;)` 重试循环，catch 所有错误（包括明确的业务拒绝）后 sleep 10 秒再调用，外面又叠了 7 天 `executeRetry` 和 `ExecuteFailure.proceedTo(ResumePayment)` 回到 `PayClaim`，形成无界重试，且没有失败记录路径。skills `core/error-handling.md`（"Do not stack unbounded retry loops"、"Does every caught error change a domain decision"）和 `core/patterns.md` Polling 一节（重试用几次尝试加 total duration、method timeout 本身就是上限）都要求让 Dex retry policy 负责重试、用有界策略和 failure route 记录失败。
- 次要：`AwaitManager` 的 `executeRetry` 只有 30 秒且无 failure route（Execute 是纯逻辑，风险低）；流程开始到第一个 Step 提交之前读状态返回 `initializing`，可以用 `startFlow` 的 `attributes`（InitialAttribute）在启动时就写入 awaiting 状态。
- 控制器做得好：稳定 requestId + `ignoreAlreadyStarted` + `IdReusePolicy.DISALLOW`，调用方提供的 decision `id` 让丢失响应后的重试幂等，lock conflict 有界退避。
- rubric 没覆盖的点：无界的 Execute 内重试循环（第 8 项只检查"覆盖数小时"，不罚无界和吞掉明确失败）；RPC 幂等（本方案用应用层 decision id 做到了，rubric 不加分）；启动时初始化 Attribute。
- `main.ts` 只演示了 submit 和 read，`decide` 只在 `ClaimController` 中提供，没有演示调用，rubric 不要求。

rubric_passed/rubric_total: 16/16
