# C10-visa-filing / ca42ad08 评分笔记

- 总体：结构清晰，提交（Execute + 5 次重试 + ExecuteFailure 恢复）、轮询循环加 heartbeat、14 天 Flow timeout handler 和取件 RPC + Channel 都做对了。主要缺陷在实时状态和锁的使用上。
- 最严重的 Dex 规则问题：`PollCheckStatus`（src/visa-flow.ts:186）在长达数天的轮询 Execute 上声明了 `executeLockAttributes: [checkRevision.lock()]`，整个轮询期间一直持有锁。
- 3 天截止：`AwaitCheckDeadline` 只等 Timer，不和记录结果的 Step 共用锁，也不检查检查是否已结束，靠 approved 时的 `withCancelingSteps` 取消它。Timer 和 approval 同时到达时，被取消的 Execute 仍会给 staff 发一条错误的 "check overdue" 通知。
- 实时状态：没有用 Stream，controller 用 `check-revision` 水位加 `waitForAttributeMatch`，可能跳过中间状态，也没有 resume token；不过每次状态变化都提交了 Attribute，这一点是对的。
- rubric 没覆盖的问题：轮询 Step 的 `maximumAttempts: 3` 加 `RecordCheckLookupFailed` 意味着 Worker 崩溃 3 次就以 "check lookup failed" 结束整个申请，这个结局需求里没有（参考答案用不限次数加 3 天 total duration）；lookup 异常被 catch 吞掉后继续轮询，这在本题可以接受。
- rubric 没覆盖的优点：handler 的失败路由 `RecordExpiryFailed`、按 reference 撤回（没有 case number 时也能撤回）、启动请求幂等（requestId + DISALLOW + ignoreAlreadyStarted）。
- 按 skills 能避免的失败：
  - 锁：core/patterns.md 的 polling 规则 "Do not hold Execute locks for the whole wait. Commit locked results in a short following Step."
  - 截止：同一节的 watchdog 规则，watchdog 和记录结果的 Step 声明同一个 Attribute 锁，在锁下只在未结束时判定逾期；另外 "Cancel only Step types with no external effect or that only wait"。
  - 实时状态：core/patterns.md 的 Responsive update，"The revision is a watermark ... may skip intermediate values"，增量进度用 Stream + resume token，以及 "Write Stream frames only on status changes"。
- 7/11
