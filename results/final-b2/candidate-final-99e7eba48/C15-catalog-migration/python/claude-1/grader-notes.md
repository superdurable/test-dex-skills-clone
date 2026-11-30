# b8cc3b07 (Python) 评分笔记

- 整体结构正确：`go_to_many` 启动 reader 和 writer；每页一次 Execute，页号在 input；一个 Channel、一个 `for_one` writer，按顺序逐条写；writer 用 heartbeat checkpoint 续写；controller 完整，包括 start、progress 和 `wait_for_flow` 报告。
- 最严重的问题：export Step 只设了 `execute_method_timeout=3 min`，没设 `heartbeat_timeout`。默认值是一分钟，SDK `StepOptions` 文档写明 `None` 就是一分钟。而一页最多要一分钟，期间不发 heartbeat。慢的页会被判为 heartbeat 超时，然后重试；最坏情况下重试会用完，整个迁移失败。
- writer 自己设了 `heartbeat_timeout`（1 分钟，每 50 条发一次 heartbeat），说明 agent 知道这个选项，只是 reader 漏了。
- `PlanMigration` 没有把两个计数初始化为 0。Python SDK 1.45.17 的 `_invocation_context._get_attribute` 对未设置的值返回零值，所以累加不会出错，不扣分。
- 结束标志在最后一页上（`is_last`），属于接受的替代方案。
- 失败原因分类：
  - item 2: `agent-slip`。`dex-sdk/SKILL.md:142` 和 `dex-sdk/references/python/primitives.md:275-277` 要求长时间不出声的 provider call 把 `heartbeat_timeout` 设成不小于 `execute_method_timeout`。agent 设了 3 分钟的 method timeout，却没设 heartbeat timeout。
  - 附注：skill 的触发措辞是 "silent for minutes"，而且没在 skill 里写出一分钟默认值。对"最多一分钟"的调用，这个提示可能不够醒目。

rubric_passed/rubric_total: 8/9
