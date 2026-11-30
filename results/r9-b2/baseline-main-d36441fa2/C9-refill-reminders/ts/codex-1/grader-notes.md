# C9-refill-reminders / b6ad3d8e 评分说明

- 整体质量：较好。一个 Flow 两个 Step（`ScheduleFirstReminder`、`AwaitReminder`），Timer 加 `StopRequested` Channel 的 AnyOf 等待，Execute 显式检查 `hasTimerFired()` 和已提交的 `StopReason`，SMS reference 由 Flow ID 加序号组成，跨重试稳定；无法解析的时间在前一个 Execute 里分支到立即发送（rubric 接受的替代设计）。compile 和 visualize 都通过。
- 最严重的 Dex 规则问题：`AwaitReminder` 的 Execute 持有 `StopReason` lock（reminders.ts:105），refill 和 STOP 两个 RPC 也拿这个 lock（reminders.ts:156），而 `sendSms` 就在这个持锁的 Execute 里调用（reminders.ts:131）。发送和重试退避期间，refill 或 STOP RPC 会因 lock conflict 失败。controller 用 15 秒有界重试掩盖了这个问题（controller.ts:67-87），但这正是 rubric 第 2 项明列的失败情形；visualize 也给出了 `locked_method_external_call` 警告。
- 正确做法（skill SKILL.md 中 "No external call under a lock that an RPC takes"、core/self-check.md:35）：在持锁的 Step 里检查 stop 并提交发送决定，下一个不持锁的 Step 再调用 SMS gateway；或者不加锁，接受“已决定的发送可以完成”的设计。
- rubric 未覆盖的点（偏负面）：`waitFor` 用 `Date.now()`（Worker 时钟）算 Timer 延迟，而不是 Dex 提供的 `context.firstAttemptAt`；在 rubric 接受的延迟容忍范围内，不扣分。`ScheduleFirstReminder` 也持有同一个 lock，没有必要（它只做本地解析，visualize 的第二条警告是误报，但这个 lock 仍会让 RPC 在这期间冲突）。
- rubric 未覆盖的点（偏正面）：下一次提醒以 gateway 的确认接受时间加 72 小时为准，接受时间来自 gateway 的去重账本，跨重试稳定；Execute 发送前检查 cancellation signal；controller 用 requestId、`ignoreAlreadyStarted` 和 `DISALLOW` 做幂等启动，Flow 关闭后再发 refill 或 STOP 会返回已记录的结束原因。
- 不计分的差异：夏令时重复的本地时间被当作无法解析（`disambiguation: "reject"`），参考实现取较早的时刻；用一个无 payload 的 Channel 加 RPC 写入的 Attribute 记录结束原因（rubric 接受这种替代方式）。
- 8/9
