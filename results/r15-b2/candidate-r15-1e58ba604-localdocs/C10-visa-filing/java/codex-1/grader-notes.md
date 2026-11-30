# f5a29bea / C10-visa-filing 评分说明

- 整体：Java 实现结构清楚，一个 Flow 加 HTTP controller，compile 和 visualize 都通过。用 WaitFor Timer shape 轮询，调用了提供的 portal 和 notification 服务，没有自己写 fake。submit 用 Flow ID 作 reference，services-summary 里没有重复 apply 的 business key。状态都提交到 `state` Attribute 并带 `revision`，controller 用 `waitForAttributeMatch` 等待变化。
- 最严重的 Dex 规则问题（item 4）：3 天期限是 `SubmitApplication.execute` 用 Worker 时钟（`Instant.now()`）算出来、存进 Attribute 的 `checkDeadline`，只在轮询 Execute 里做时钟比较时才判定 overdue，轮询 Timer 也按它截断。没有独立的 watchdog（`AnyOf(Timer(3 days), check-finished Channel)`）。轮询 round 重试、backoff 或排队时，这个期限不会触发。
- 替代机制算通过：item 1 不用 retry policy 加 `ExecuteFailure`，而是把 422 拒绝当正常分支，在 State 里计数，满 5 次进 `AlertStaff`。item 7 不用 Channel，RPC 直接返回 `StepMovement` 到 `FinishPickup`。item 8 没显式写 `timeoutPolicy(HANDLER)`，但 SDK 1.45.2 的 `resolveTimeoutPolicy` 在 Flow 有 handler 时把 DEFAULT 解析成 HANDLER（已用 javap 核对）。handler 通过 goTo 把撤案和通知交给后续 Step 做。
- rubric 没覆盖的问题：`PollSecurityCheck`、`AlertStaff`、`WithdrawCase`、`NotifyExpiration` 都没有 execute failure route。重试用尽（例如 notify 持续失败，或轮询遇到非 IOException 的错误）时 Flow 直接失败，留不下业务状态。
- rubric 没覆盖的问题：记录 `check overdue` 后还会继续轮询，之后的 approved 会把状态改成 `awaiting pickup`，覆盖掉 overdue（README 说是有意这样设计）。`WithdrawCase` 在提交结果不确定时会用原 reference 重新提交，拿到 case 再撤回，可能只为了撤案而新建一个 case（README 已说明）。
- 好的地方：handler 用 `submission-unresolved` 锁和轮询、提交串行。RPC 只锁 `state`，不和轮询抢锁。portal 调用设了 HttpClient 5s 请求超时，在 12s method timeout 之内（Java 阻塞 I/O 收不到 cancellation，有这个 client timeout 就够了）。
- 怎么避免 item 4 失败：按 skill `polling-and-timers.md` 的 "Deadline watchdog" 一节做。那一节明确说 "Computing the next round's Timer from a stored deadline does not cover that retrying round"，也说 Worker 时钟检查替代不了 watchdog。提交后应该 `GoToMany` 同时起轮询 Step 和一个 3 天 Timer watchdog。
- 怎么补上 failure route：按 skill 的 Execute failure recovery 规则，给有外部调用的 Step 都配 execute failure route。

10/11
