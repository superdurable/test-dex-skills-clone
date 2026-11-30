# dd219a55 / C1-expense-approval 评分说明

- 整体质量很高：TypeScript，typecheck 和 `dexcli visualize` 都通过且无诊断。流程拆成 `SubmitClaim`、`AwaitManagerDecision`（channel 与 3 天 `Timer` 的 `AnyOf`）、`AwaitFinanceDirectorDecision`（无 Timer）、`ReimburseClaim`、`ReimbursementStalled`、`AwaitPayrollRetry`。
- 并发决策：`submitDecision` 是带 `decisionPhase` 锁的 transactional RPC，检查并关闭回复窗口是一次原子操作；`AwaitManagerDecision` 的 Execute 用 `executeLockAttributes` 拿同一把锁，所以升级与经理迟到的决策不会出现"先被接受、后被忽略"的情况。它用锁住的 phase 代替 `HasTimerFired`，效果相同，而且更能防竞争。
- 失败者收到的是业务结果 `accepted:false` 加 reason，不是 RPC error；controller 把它原样返回给调用方，满足"要告知对方"，按第 5 项的替代方案判通过。
- 付款：reference 为 `reimbursement-<flowId>`，在 Step Execute 里调用；重试 3 天，之后转到 stalled 状态等运维 RPC 再试，不会吞掉错误或误标 PAID。
- 没有发现严重的 Dex 规则违规。
- 小问题（rubric 未覆盖）：`AwaitManagerDecision` 的 `executeRetry` 只有 5 次/30s，且没有 `executeFailure` 路由；Execute 只做 Attribute 读写，风险低，但重试用尽会让 Flow 失败。`requestReimbursementRetry` 在未 stalled 时也会 publish，留下的消息以后会被 `AwaitPayrollRetry` 立即消费（无害，但语义不严谨）。
- rubric 没看到的优点：start 用由 input 派生的 `requestId` 加 `ignoreAlreadyStarted`，能区分同一请求的重试和不同 claim 复用编号；RPC 还检查 actor 是不是该 claim 的经理或财务总监，并拒绝员工给自己审批。
- 没有失败项，不需要指出对应的 skill 指引。
- rubric_passed/rubric_total: 17/17
