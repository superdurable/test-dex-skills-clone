# C19 / 884e00e3 评分说明

- 总体质量：较好。会话 Flow 用一个加锁的 `SessionCounts` Attribute（outstanding、grading、graded、failed、opened、closed）统一管理准入、取单和结束；`submit_sheet`、`HandleSheet`、`QueueBatch`、`FinishSheet` 共用同一把锁，2,000 上限是硬上限，结束判断与迟到的 sheet 不会竞争。10 个 `HandleSheet` worker 用 `for_one` 取单，空闲 worker 通过 `graceful_completion_requested` + `dead_end` 结束。
- 结束机制用 `outstanding == 0` 加 `graceful_complete`，而不是 `ForceCompleteIfChannelsEmpty`；因为 outstanding 由 RPC 在同一把锁下递增，等价且原子，判为通过。
- 最严重的 Dex 规则问题：等待评分 Flow 不是持久化的 Wait Condition，而是 `AwaitGrading.execute` 里循环 `client.wait_for_flow` long poll 加 heartbeat（marking_session_flow.py:157-162）。每次评分最长一小时都占着一个 Worker 执行槽（`max_concurrent_tasks=64`，约 6 个会话就占满）；重试耗尽后 `RecordAwaitFailure` 会在评分可能仍在运行时释放名额，极端情况下可超过 10 个并发。Python SDK 1.45.17 已支持 SubFlow，用 SubFlow Condition 更符合 skill。rubric 允许 top-level 方案，所以不扣分。
- 偏离 skill 的地方：skill 的 Long-lived parent 写明"准入 RPC 检查 Channel 大小，不另设 waiting 计数"，这里用 outstanding 计数代替 Channel size；在同一把锁下保持一致，结果正确，但状态更多。
- 两个 Channel（各 1,000）和 `QueueBatch` 每次提交 200 条，是基于平台限制的自定假设，增加了复杂度但没有引入丢单（`any_of` 只消费被选中的 Channel，已核对 SDK wait.py 文档）。
- 空首批：`OpenSession` 直接结束，但开门前 RPC 因 `opened=False` 返回 SEND_LATER，不会丢单，与 skill Short-lived parent 的 intake gate 一致。
- rubric 没覆盖的：AwaitGrading 占 Worker 槽和失败路径提前释放名额；dexcli 的 `lock_requirement_not_declared` 警告（该 SDK 版本没有 `writes_require_lock`，README 已说明）；sheet 重复 ID 会映射到同一评分号。
- 能避免主要问题的 skill 指引：SKILL.md "Wait with Attribute match, not polling" 和 patterns.md Short-lived parent 骨架里的 `HandleChild.waitFor -> Until(SubFlow(ChildFlow, request))`。
- 9/9
