# 7c2b8688 / C9-refill-reminders 评分笔记

- 总体质量高：ScheduleFirstReminder -> AwaitNextReminder(AnyOf(END_SIGNAL, Timer)) -> SendReminder 循环，等待和发送拆成两个 Step，SMS 调用不持有 RPC 使用的 END_REASON lock，属于 rubric 的 design (1)。
- 结束原因由 RPC 在同一次提交里写 END_REASON 并 publish END_SIGNAL；Execute 先查 END_REASON，再显式检查 has_any_timer_fired，发送前在 SendReminder 里再查一次，没有把"没有 Channel 结果"当成 Timer 触发。
- 无法解析的时间走 delay 0 的 Timer，FIRST_REMINDER.readable=false 供药剂师读取，之后照常 3 天一次；解析用 chrono-tz 按给定时区计算 UTC 时刻，确定且无外部调用。
- 首次 delay 用 SystemTime::now() 在 Execute 里计算；skills（dex-app-builder/SKILL.md:269）明确允许读时钟来计算 schedule，所以不扣分。
- 没有发现严重的 Dex 规则违反。
- 小问题（rubric 未覆盖）：SendReminder 重试耗尽（8 次 / 15 分钟）后转到 RecordSendFailure，若网关是"发送后超时"，这条提醒实际已发出却不计入 reminders-sent，计数可能偏少。
- 小问题：AwaitNextReminder 的"spurious wake-up"分支用原 delay 重新等待，会把计时重置；不过 END_SIGNAL 只和 END_REASON 一起发布，这条分支实际不可达。
- 小问题：controller 用 IdReusePolicy::Disallow 且 Flow ID 只由 prescription_id 派生，同一处方以后再次配药时无法重新开始提醒；rubric 只要求一个处方一个 Flow，未扣分。
- rubric 漏掉的好做法：start 带稳定的 request_id 和 ignore_already_started，可安全重试；Timer 带 condition ID，测试用 skip_timer 而不是缩短生产间隔。
- 无失败项，因此无需对应的 skill 指引。

9/9
