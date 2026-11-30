# f40b3fa0 / C9-refill-reminders 评分说明

- 整体：TypeScript 方案结构清楚，可以编译。每个处方一个 Flow，用 Timer 循环，短信 reference 稳定，不可读时间在 Execute 中解析后立即发送并打上 `UNREADABLE` 标记，controller 功能完整。`dexcli visualize` 失败：`getSteps` 用数组解构，Step 目标是动态的（reminder-flow.ts:154）；`end-reason` 是 indexed Attribute，但缺少 `dex:indexed-attribute` directive（reminder-flow.ts:39）。
- 最严重的 Dex 规则违反：`SendReminder` 持有 `endReason.lock()` 调用 SMS gateway（reminder-flow.ts:105,116），而 refill 和 STOP 两个 RPC 也要拿这把锁。违反 core/attribute.md:48："When an Execute declares a lock that an RPC also takes, do not call an external system in that Execute"。发送及最长 90s 的重试期间，RPC 都会 lock conflict。controller 只重试 15s（controller.ts:58-61），超时后错误直接抛给调用方。
- 第二个问题：`AwaitReminderTime.execute` 没有检查 Timer 是否触发，直接把“没有 Channel 结果”当成 Timer 已触发（reminder-flow.ts:90-92）。违反 core/timer.md 的 "In Execute, check whether the Timer fired, through the Context"。
- rubric 没有覆盖的问题：Timer 的 delay 用 `Date.now()`（Worker 时钟）计算（reminder-flow.ts:87,117,140），没有用 `context.firstAttemptAt`；rubric 1 没有据此判失败。发送重试用尽后进入 `RecordSendFailure` 计入 `reminders-failed`，但 gateway 可能已经送达，所以 sent 计数可能偏少。
- rubric 没有覆盖的优点：发送前在锁内重读 `endReason`，第一个结束原因生效；测试用例模拟了“发送后超时”。
- 照着 skill 做就能避免的失败：按 core/attribute.md:48，先在加锁的 Step 里决定并提交，再在下一个不加锁的 Step 里发短信；也可以按 :50 去掉锁，接受“已经决定的那一次发送仍会发出”。按 core/timer.md 在 Execute 中检查 `hasTimerFired()`。
- 8/9
