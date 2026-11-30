# 63743a67 (Python) grader notes

- 整体质量高：一个 Flow 一个处方，ScheduleFirstReminder 在 Execute 里解析时间（rubric 接受的替代设计），Remind 循环自身，3 天间隔是常量，SMS reference 由处方 ID + 已提交的计数得到，重试稳定。
- 额外的好设计：Timer 赢了之后用 `execute_load_channels` 检查 `pending_messages`，有 refill/STOP 待处理就重新等待（delay 0），比 rubric 要求更严；发送失败重试耗尽后走 PauseAfterSendFailure，同一 reference 1 小时后重试。
- 最严重的 Dex 规则违反：`Remind.execute`（flow.py:117-122）从不调用 `context.has_timer_fired()`，把“没有 Channel 结果”当成 Timer 触发。当前 Wait 形状下行为碰巧正确，但这正是 rubric 第 2 项写明的 fail 形态。
- rubric 没覆盖的：Channel 声明顺序（Channels 在前）让 refill/STOP 与 Timer 同时就绪时优先结束，是好的；`LAST_SEND_PROBLEM.set(context, None)` 用 None 清空 str Attribute，是否被 SDK 接受未验证，不计分。
- 第 2 项失败原因分类：`agent-slip`。skills 写得很清楚：`dex-sdk/references/core/timer.md:19`（"In Execute, check whether the Timer fired, through the Context, before you assume which Condition won"）、`core/patterns.md:528`（"Never treat 'no Channel result' as 'the deadline passed'"）、`python/primitives.md:97`；Reminder 骨架 `core/patterns.md:335` 也是先判断 Timer。
- 同语言对比（与 dbcc7087）：两者都在 Execute 里解析并用 `flow_started_at` 算延迟；dbcc7087 显式检查 Timer，本 run 没有，判分已保持一致。

8/9
