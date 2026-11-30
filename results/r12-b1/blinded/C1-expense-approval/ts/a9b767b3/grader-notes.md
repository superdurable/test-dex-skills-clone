# a9b767b3 / C1-expense-approval 评分说明

- 整体质量高：Flow 分 ReceiveClaim / ManagerDecision / FinanceDirectorDecision / PayClaim 四段，另有 PaymentNeedsAttention + AwaitPaymentRetry 作为付款重试耗尽后的失败路径；compile 和 visualize 都通过，visualize 0 告警。
- 并发决策：decideClaim 锁 `claim-state`，检查 `awaiting` 与 role，原子写入已决状态后 publish；输家拿到 lock conflict（controller 短暂重试）或 `accepted=false` + reason。拒绝用结构化结果而不是抛错，但调用方能看到，符合"must be told"。
- 3 天升级：`Wait.anyOf(Channel, Timer.byDuration(3d))`，Execute 不调用 `HasTimerFired`，而是根据仍为 `pending-manager` 的状态判断升级；因为 ManagerDecision 用 `executeLockAttributes` 与 RPC 共用同一把锁，状态是唯一事实来源，与参考答案的保证等价。Timer 触发后、Execute 运行前到达的经理决策会被接受，这在业务上是可以接受的。
- 付款：reference `payroll-${flowId}` 在重试和重启后都稳定；retry 总时长 3 天 + failure route，覆盖"down for hours"。
- 最严重的 Dex 规则问题：无。
- rubric 没覆盖的小问题：retryPayment RPC 只检查 `paymentNeedsAttention`，而重新付款前不清掉这个标志，重复调用会在 Channel 里堆积多余消息；role 由调用方自报，没有身份校验（经理有 actor 校验，财务总监没有）；`executeMethodTimeoutMs` 与 `heartbeatTimeoutMs` 都设为 60s，但没有显式 heartbeat，等于只靠 method timeout 限定单次尝试。
- rubric 没覆盖的优点：start 用由内容派生的 requestId + `ignoreAlreadyStarted` + `DISALLOW`，同一单号不同内容会被报告为重复；controller 把已关闭 Flow 上的 RPC 映射为明确的拒绝。
- 没有失败项，无需引用 skill 建议。

16/16
