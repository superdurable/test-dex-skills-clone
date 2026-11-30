# a9ca7969 评分笔记（Python）

- 总体质量很好：调度 go_to_many 防漂移；重试策略显式设置 3 次、7 小时总预算和 2 小时心跳；失败原因来自 recovery_error.detail；决策 RPC 在 FAILED_EXPORTS 锁下检查 decision 为空并写入，同一提交发布到按编号 key 的 ChannelMap；完成按 booked+skipped==total。
- 没有发现违反 Dex 规则的问题。
- 次要：execute_method_timeout 正好 2 小时，没有余量；FAILED_EXPORTS 是单个 list Attribute（360 个导出时体积可控）；已决但未处理的条目仍出现在 failed_awaiting_decision 中（带 decision 字段区分）。
- rubric 未覆盖的优点：有针对真实 server 的端到端测试，用 Client skip_timer 跳过 Timer，验证每次失败只接受一个决策；controller 处理 RPC 锁冲突重试。
- 无失败项。

rubric_passed/rubric_total = 12/12
