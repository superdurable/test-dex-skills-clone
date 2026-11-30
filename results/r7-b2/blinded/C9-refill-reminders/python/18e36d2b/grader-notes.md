# 18e36d2b / C9-refill-reminders 评分说明

- 总体质量高：每个处方一个 `PrescriptionReminderFlow`，`ScheduleFirstReminder` 解析时间并决定首个 Timer 延迟，`SendReminder` 以 `AnyOf(Timer, END_SIGNAL)` 循环；SMS reference 由 Flow ID 和序号派生，计数用绝对值写入，visualize 0 告警。
- 结束机制比参考答案更强：RPC 在 `ENDED_BY` 锁下写入结束原因并 publish，`SendReminder` Execute 声明同一把锁（flow.py:112-116），rubric 第 2 条明确接受这种设计。
- 最严重的 Dex 规则问题：Execute 持有 `ENDED_BY` 锁时调用可能超时的 SMS gateway，违反 skill 的 "Locks cover short commits only"（SKILL.md:271，self-check.md:70）。README 承认是有意为之。Execute 也没有显式设置 retry 总时长/次数（只设了 30s method timeout），锁会在重试和 backoff 期间一直保持，refill/STOP RPC 会遇到 `RpcLockConflictError`；controller 只退避约 12 秒（8 次）就放弃。
- 小问题：`SMS_TIMEOUT_SECONDS` 定义了却没传给 gateway（flow.py:23），README 写的 "gateway call bounded to 10s" 与代码不符；5 次超时后把这次提醒记为 failed，但 gateway 可能其实已发出，`reminders-sent` 可能少算。
- 首个提醒在 Execute 中用 `datetime.now()` 计算延迟（flow.py:79），skill 允许这样计算时间表（以提交的值为准），不扣分。
- rubric 漏掉的点：没有检查在 Execute 上加锁时有没有设短重试预算，也没有检查 RPC 遇到锁冲突时调用方的行为；rubric 第 2 条接受加锁方案，但没有要求它遵守 "locks cover short commits" 规则。
- 本案没有因 rubric 失分。如果遵守 SKILL.md:271 和 patterns.md:720（锁内只做短提交，并给加锁的 Execute 设短重试预算），可以去掉慢调用持锁的风险；也可以按 rubric 接受的简化，不加锁，靠下一次 wait 结束提醒。
- rubric_passed/rubric_total: 9/9
