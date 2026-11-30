# 7cf134c0 / C10-visa-filing 评分笔记

- 总体质量高：Java 编译和 `dexcli visualize` 都通过；提交用 Execute + `maximumAttempts(5)` + `onExecuteFailureProceedTo(RecordSubmissionFailure)`，轮询用 Polling with WaitFor Timer 形态（`PollSecurityCheck` 等 1h Timer 后单次 lookup，`RecordCheckStatus` 在 `application-state` 锁下提交变化）。
- 3 天期限是标准 deadline watchdog：`RecordSubmission` 用 `goToMany` 同时调度轮询和 `WatchCheckDeadline`，两者共享 `application-state` 锁，结果 Step 用 `withCancelingSteps` 取消 watchdog；due 时间由 Worker 时钟算出后随决策提交，skill 允许"读时间计算 schedule，以提交值为准"。
- 14 天由 Flow timeout + HANDLER 策略覆盖；`handleTimeout` 在没有 case number 时按提交 reference 撤回，覆盖了在途提交，比 rubric 要求更周全。
- 没有发现严重的 Dex 规则违反。
- 次要问题 1：多个 Step 和 RPC 里的 `deadlineReached()` 用 Worker 时钟对比 `getFlowStartedAt()+14d` 后返回 `deadEnd()`，与 Flow timeout 重复。按 skill 的 DeadEnd 语义（没有 GracefulComplete 时 Flow 保持运行），它不会吞掉 timeout handler，但增加了复杂度，Worker 时钟偏差时会提前停掉一个分支。
- 次要问题 2：`RecordCheckStatus` 也用 `Instant.now()` 对比 due 来补记 overdue，与 watchdog 双路径；两者在同一把锁下，结果一致，但逻辑冗余。
- 次要问题 3：Java 阻塞调用 `services.lookup` 没有 client timeout（stub，按 rubric 不计分），只靠 Execute 方法超时兜底。
- 次要问题 4：`handleTimeout` 先做外部调用再提交 EXPIRED；靠 stub 稳定 receipt 保证重试幂等，可接受。
- rubric 没覆盖到的优点：`state-revision` Attribute 让 watcher 用 `greaterThan` 等待不漏变化；controller 处理 Flow 已关闭的 RPC 异常并回读结果；`requestId` 用输入哈希避免重复启动冲突。
- rubric 没覆盖到的风险：overdue 之后继续轮询直到 14 天，README 写明了是有意设计；`PollSecurityCheck` 没有失败路由，lookup 持续出错时会走默认重试策略并可能让 Flow 失败。
- 对应 skill 指引：SKILL.md 的 "Deadlines that trigger work are durable Timers" 和 patterns.md 的 "Deadline watchdog"；按它们做，就不需要那些 Worker 时钟的 `deadlineReached` 守卫。

11/11
