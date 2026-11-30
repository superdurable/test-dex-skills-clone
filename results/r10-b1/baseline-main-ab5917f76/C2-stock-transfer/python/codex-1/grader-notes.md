# a7019065 / C2-stock-transfer 评分笔记

- 总体质量高：preflight、四个独立 stage Step、每个 Step 1 小时 `total_duration`、`on_execute_failure_proceed_to(ReverseTransfer)`、1 天的 reversal 重试、`<flowId>/<stage>` 与 `/undo` reference、`status` Attribute 四种取值、controller 用 `start_flow` + `get_attributes` 读同一个 Flow ID，全部成立；compile 和 `dexcli visualize` 都通过。
- 最严重的 Dex 规则问题：`transfer_flow.py:61-64` 的 `require_time_remaining` 用 `datetime.now()` 对比 `context.first_attempt_at + budget`，在 stage Step 和 `ReverseTransfer` 的每次 undo 前（187 行）抛 `TimeoutError`。SDK 文档写明 Dex 不让排队中的 retry 按预算过期；这个守卫会拒绝已排好、只是晚发到 Worker 的重试（例如 Worker 宕机跨过 1 小时或 1 天边界），比 retry policy 更早结束，结果不等价。
- 这个问题在 reversal 中危害最大：undo 循环中途抛错会走 `RecordRollbackFailure`，库存和账本留在半撤销状态，而本来这次重试可以撤销完。
- 另外 Worker 本地时钟与 server 给的 `first_attempt_at`（秒级精度）有偏差时，截止时间会提前或推迟。
- rubric 没覆盖、值得肯定的做法：reversal 会把失败的那个 stage 一起撤销（覆盖"超时但已生效"的情况）；fake 的 `reverse` 写入 reversal 记录，阻止原操作晚到后再生效；`RecordCheckFailure` 把预检重试耗尽和 refused 分开；start 使用稳定的 `request_id` + `ignore_already_started`，同一 ID 带不同参数时报冲突。
- rubric 没覆盖的小问题：rollback 期间 status 仍是 `in_progress`（README 已说明），员工看不到"正在撤销"；README 和代码都用 `in_progress`，和 prompt 里的 "in progress" 写法一致，可以接受。
- 能避免失败的 skill 指引：SKILL.md 里 "Deadlines that trigger work are durable Timers" 一条，以及 `RetryPolicy` 文档"total duration 只控制重试调度"的说明。按这些做，1 小时和 1 天的边界只交给 retry policy（或 Timer watchdog），Execute 里不用时钟做判断。
- 13/14
