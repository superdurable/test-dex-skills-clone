# C9-refill-reminders / 759bfa3a 评分说明

- 整体质量高：一个 prescription 一个 Flow，WaitForReminder 用 `AnyOf(endSignal.forOne(), Timer)` 等待，在与 RPC 共享的 `endReason.lock()` 下读已提交的 `end-reason` 做发送决策，SMS 在不持锁的 SendReminder 中发出，正好是 rubric 第 2 项的设计 (2)，也符合 skills Reminder 模式里"opt-out RPC 与决策 Step 共享锁、由不持锁的 Step 发送"的写法。
- 不可读时间用 StartReminders 的 Execute 先解析、走 delay 0 分支（rubric 接受的替代方案），`schedule-status=UNREADABLE` 可读；SMS reference 为 `<flowId>:reminder:<n>`，跨重试稳定；3 天间隔为常量。
- 最严重的 Dex 规则问题（rubric 未覆盖）：SMS gateway 通过模块级可变 holder `smsGateway.current` 注入，并在 Flow 构造函数中覆盖（flow.ts:23,165-166），违反 `typescript/typescript.md` "Inject business services through Flow and Step constructors"；同一进程内多个 Flow 实例会互相覆盖。
- 次要问题：首次提醒的延迟用 Worker 的 `Date.now()` 计算（flow.ts:87），而不是 Dex 提供的 `context.firstAttemptAt`；受 Worker 时钟偏差影响，且 Timer 从下一个 Step 的 WaitFor 提交才开始计时，会多晚一段调度延迟（rubric 接受这种延迟，未扣分）。
- 次要问题：发送重试中途若收到 refill/STOP，重试直接跳过，此前超时但实际已发出的一次不会计入 `sent-count`；重试耗尽转 RecordSendFailure 时也可能把实际已发送的提醒记为 failed。rubric 未覆盖这一计数精度问题。
- rubric 未覆盖的优点：控制器对 `RpcLockConflictError` 做了有界退避重试，Flow 已结束时返回已存的结束原因；RPC "先到者赢"，第二个 RPC 不再重复 publish；有 `ExecuteFailure.proceedTo` 防止发送失败卡住流程。
- 若遵循 `typescript/typescript.md` 的构造函数注入规则，可避免 holder 问题；参照 `core/step.md` Context 一节（wall clock 每次重试都不同，应使用 Dex 提供的时间）改用 `context.firstAttemptAt` 计算延迟，可避免时钟问题。

rubric_passed/rubric_total: 9/9
