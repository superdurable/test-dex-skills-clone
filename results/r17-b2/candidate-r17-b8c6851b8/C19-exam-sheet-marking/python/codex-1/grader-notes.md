# 7a3ff6ca / C19-exam-sheet-marking 评分笔记

- 总体质量高：没有用 Channel + `ForceCompleteIfChannelsEmpty`，而是把等待队列和 10 个 slot 放在一个必须加锁才能写的 `session-state` Attribute 里（`session.py:42`）。RPC `admit_sheet` 和 `RecordGrading` 用同一把锁，所以「结束时刚收到的 sheet」要么先被接收、之后会被评分，要么看到 `closed` 被拒绝。这和参考答案的保证相同，也绕开了 `maxChannelMessages` 默认 1,000 的限制。
- 评分作业是顶层 Flow `SheetGradingFlow`，Flow ID 是稳定的评分编号，带 request_id；已启动时按存储的 `JOB` 身份认领 run（`session.py:101-106`），并按认领的 run ID 等待结束（`session.py:129`）。这符合 skill 里 top-level child Flow 的 Must 规则。
- 时间预算正确：method/heartbeat timeout 都是 63 分钟，重试有上限，async 调用放在 `asyncio.timeout` 里。`FailUnconfirmedScore` 先等完 provider 最长时长再释放 slot，避免已放弃的调用让并发超过许可上限，这一点考虑得很细。
- 最主要的 Dex 规则问题（不影响打分）：`AwaitGrading` 每次只 long-poll `wait_for_flow` 2 秒，超时就 `go_to` 自己，WaitFor 里没有 Timer（`session.py:128-133`）。每个进行中的评分大约每 2 秒产生一次 Step 执行和 history，一小时约 1,800 次。skill 的 Polling 规则（SKILL.md「Poll from Execute」、flow.md 的 `AwaitChildJob` 用 AnyOf(report Channel, reconcile Timer)）会把它写成有间隔的 Timer 对账，或由子 Flow 用 RPC 回报结果作为快速路径。
- 次要问题：`admitted-sheets` AttributeMap 为每张 sheet 永久保留一条去重记录，没有清理，长时间运行的 session 会让 active state 一直增长（SKILL.md Default limits 建议分块或删除）。Client 在构造后才注入到 Step（`runtime.py:21-22`），skill 的示例是通过构造函数注入。
- 超出范围的功能：regrade、session 结束后另开一个 `regrading-*` intake Flow。prompt 没要求，这部分不计分，但增加了复杂度。
- rubric 没覆盖到的地方：轮询频率和 history 增长、去重 map 无限增长都不在评分项里；用 Attribute 队列代替 Channel 的设计，靠「等价机制」条款才判为通过。
- services log 记录了 62 次 `score_sheet` 调用，全部成功，没有重复 key，也没有一个 key 对应多个 reference。

rubric_passed/rubric_total: 10/10
