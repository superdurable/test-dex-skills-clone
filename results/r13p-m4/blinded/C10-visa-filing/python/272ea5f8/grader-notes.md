# C10-visa-filing / 272ea5f8 评分说明

- 总体：结构紧凑、正确的 Python 同步实现。提交走 Execute，带稳定的 reference、5 次重试和 ExecuteFailure 恢复路径。状态查询用 WaitFor Timer 形态，每次 Execute 只查一次。14 天截止用 Flow timeout 加 handler。实时状态有 Attribute 作为记录，Stream 只作推送。所有调用都走提供的服务，没有自写的替身（services-summary 里没有重复生效的业务键）。
- 最严重的 Dex 规则问题（item 4）：3 天的 "check overdue" 用轮数上限 `MAX_POLLS = 3 days / 30 s + 1`（`flow.py:18`、`_next_poll`）来表示，README 也写明是 "counted, not wall-clock"。这个上限限制的是查询次数，不是经过的时间。每轮还要加上调用延迟、重试退避和 Timer 的延迟，`PollFailed` 也会消耗轮数，所以实际触发会明显晚于 3 天。
- 如果按 skill 的 `references/core/patterns/polling-and-timers.md#deadline-watchdog`（SKILL.md:186、364、376）来做就能避免：从提交起启动一个 watchdog Step，用 `AnyOf(Timer(3 days), check-finished Channel)` 等待，再和记录结果的 Step 共用一个锁。
- rubric 没覆盖的问题：`dexcli visualize` 失败。7 个 Step 都缺 `dex:group` 和 `dex:explanation`；`PollFailed` 把 Dex decision 藏在 `_next_poll` helper 里（`hidden_dex_decision`），连带 `CheckOverdueStep` 被报成不可达。fdg-authoring 的指导要求直接写 directive，decision 要在 Step 方法里内联返回。
- rubric 没覆盖的问题：`yield CHECK_STREAM.write` 发生在 Execute 的 decision 提交之前，而 controller 收到消息后读的是 Attribute，所以可能读到旧状态，要等到下一条消息或 20 s 的 long-poll 超时才更新。这只是延迟，不会丢失状态。
- 次要问题：通知接口没有去重键，恢复 Step 重复执行时可能重复发通知（参考答案也接受这一点）。同步 urllib 调用不响应取消，但设了 15 s 的 client timeout，符合推荐做法。
- 好的地方：pickup RPC 用 `pickup-slot-requested` 锁防止重复选择，并且只在 approved 之后接受。timeout handler 只在 `case-number` 存在时撤回案件。

10/11
