# a698c571 / C10-visa-filing 评分笔记

- 整体质量较好：提交在 Execute 中进行，用 `context.flowId` 作为 reference，重试 5 次后走 `ExecuteFailure` 到 RecordSubmissionFailure，再到 NotifyStaff。轮询采用 WaitFor Timer 形态，查询在 Execute 中进行，并传入 `cancellationSignal` 和 8s 客户端超时。14 天用 Flow timeout 加 HANDLER，handler 撤回 case 并通知旅客。controller 用 `waitForAttributeMatch(state-revision)` 等待变化。调用真实提供的服务，`services-summary.json` 中没有重复 apply。
- 最严重的 Dex 规则问题（item 4）：3 天期限 `checkDueAt` 由 Worker 的 `Date.now()` 计算（visa-flow.ts:74）。每轮 WaitFor 再用 Worker 时钟重新推导剩余时间并建 Timer（visa-flow.ts:118-121），没有独立的 deadline watchdog。skill `polling-and-timers.md:47` 明确说这种形态不覆盖正在重试的那一轮。
- 业务缺口（rubric 未单独计分）：记录 `check overdue` 后仍 `goToMany(NotifyStaff, PollSecurityCheck)` 继续轮询（visa-flow.ts:134-137），之后的 approved/refused 会覆盖 `check overdue`，所以 overdue 不是稳定的记录结果。参考实现在 overdue 后关闭检查。
- 多处 Step 用 Worker 时钟比较 `expiresAt` 并 `deadEnd`（visa-flow.ts:72,88,127,141）。DeadEnd 不会关闭 Flow，所以 Flow timeout 仍然生效，不算错误，但属于多余的期限检查（skill 说等待中的 Step 不需要自己的期限检查）。
- 状态 Attribute 是整个 `application-state` JSON 加 revision 计数器，能满足实时更新和新打开页面读取当前状态。
- 通知服务不支持 idempotency key，代码仍发送 `idempotency-key` header；重复通知的风险与参考实现一致，可以接受。
- 客观结果：compile pass；visualize 被 harness 记为 error，`visualizeFiles` 为空且没有诊断，看起来是 harness 侧问题，不计入 rubric。
- 可避免失败的 skill 指引：按 `polling-and-timers.md` 的 Deadline watchdog（第 58-62、127 行），在提交后用独立的 Step 等待 `AnyOf(Timer(3 days), check-finished Channel)`，并与记录结果的 Step 共用锁，就能通过 item 4，也能避免 overdue 被覆盖。
- rubric_passed/rubric_total: 10/11
