# b0653775 / C16-water-meter-bursts 评分笔记

- 总体质量高：每个 meter 一个 Flow ID（`meter_flow_id`，sha256），首条 reading 作为 start input，后续 reading 经 `enqueue_reading` RPC 发布到 `readings` Channel，只有 `TakeNextReading` 用 `for_one()` 消费。
- 两个服务调用拆成 `RecordConsumption` -> `CheckForLeak` 两个 Step（rubric 列为可接受的替代），都在 Execute 中；consumption reference 为 `meter_id:sequence`，服务日志无重复 applied。
- `CheckForLeak` 结束时返回 `force_complete_if_channels_empty(..., StepMovement.of(TakeNextReading, None), READINGS)`，回退到唯一消费 Step，和参考答案的原子检查保证相同。
- controller 先调 RPC，not running 时用 `ALLOW_IF_NOT_RUNNING` + 由 reading 派生的 request_id + `ignore_already_started=True` 启动，`FlowAlreadyStartedError`/`FlowClosingError` 时回到 RPC 重试，完全符合 Root Flow admission 规则。
- 最严重的 Dex 规则问题：无。
- 次要问题（rubric 未覆盖）：`raise_for_status()` 让 4xx（如校验错误）也进入重试，加上 `on_execute_failure_proceed_to(Retry*)` 的 30 秒 Timer 回环，一个永久失败的 reading 会无限重试并堵住该 meter 的队列；更好的做法是区分可重试错误。
- 次要问题：controller 的退避重试循环没有上限（只靠 60 秒 `asyncio.timeout`），参考答案限定 3 轮；Flow ID 用 hash 降低了运维可读性。
- 额外的好设计（rubric 未奖励）：RPC 用 `FIRST_SEQUENCE` 跳过 start reading 的重发、RPC request_id 去重、`progress` 读取时核对 run_id 一致。
- 若遵循 skill 的 error-handling 指引（区分可重试与不可重试失败），可避免上述无限重试问题。

rubric_passed/rubric_total: 8/8
