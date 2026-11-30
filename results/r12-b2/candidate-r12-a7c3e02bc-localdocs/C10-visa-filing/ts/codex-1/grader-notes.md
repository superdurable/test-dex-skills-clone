# C10-visa-filing / 63a3d3e6 评分笔记

- 总体质量高：TypeScript 实现采用 WaitFor Timer 形态轮询（PollSecurityCheck 只等 1h Timer，Execute 做一次 lookup，RecordCheckStatus 加锁提交变化），3 天 watchdog（CheckDeadline）与轮询并行启动、与提交 Step 共用 `applicationState` 锁，批准/拒绝时用 `withCancelingSteps` 取消，设计正确；compile 与 `dexcli visualize` 均通过且无警告。
- 提交：`context.flowId` 作 portal reference，5 次重试后经 `ExecuteFailure.proceedTo` 进入可重复的 RecordSubmissionFailure，再由无锁 NotifyStaff 用稳定 operationId 通知。
- 14 天：Flow timeout + HANDLER 策略，handler 进入加锁的 ExpireApplication 记录并取消其余 Step，再由无锁 Step 按稳定 reference 撤回并 forceComplete，符合 skill「handler 记录结果后转入无锁 Step 报告」的做法。
- 最主要的 Dex 规则问题（未扣分）：几乎每个 Step 都用 `remainingMs()`（`Date.now()` 对比 `flowStartedAt+14d`，visa-flow.ts:97-99）做自己的截止检查，AwaitPassportPickup 还另设到 14 天的 Timer，与 Flow timeout 形成竞争的截止路径；skill SKILL.md:327 与 patterns.md「Graceful timeout」写明 Step 不需要自己的截止检查。ExpireApplication 的终态守卫使重复进入无害，所以只是冗余。
- 次要：BeginSecurityCheck 未经 lookup 就写入 checkStatus "received"；首次 lookup 要等 1 小时；RecordCheckStatus 里又用 Worker 时钟重复判断 3 天超期（与 CheckDeadline 重复，但由 `checkOverdueAtMs` 去重）。
- 外部 stub 均为同步函数，未传 AbortSignal；Timer 形态下由 Execute 方法超时兜底，rubric 不要求逐次调用超时。
- 撤回不按 case number 跳过而是按 submission reference 撤回，能覆盖「已提交但尚未记录 case number」的竞态，按 skill「withdraw work by its stable reference」判为通过。
- "check overdue" 后仍继续轮询，之后批准会把状态改为 awaiting pickup；需求没说要停止，rubric 也未覆盖这一点。
- rubric 未覆盖的优点：controller 对 RPC 锁冲突有限次重试，Flow 关闭后回读 Attribute 给出确定答复；`applicationVersion` 计数让观察者无遗漏地等待任意状态变化。
- 若遵循 skill「Steps need no deadline check of their own for the Flow timeout」即可去掉上述冗余的 Worker 时钟截止检查。

rubric_passed/rubric_total: 11/11
