# C15 评分笔记 (327485a1)

- 整体质量高：`BeginMigration` 用 `go_to_many` 同时启动 reader 和 writer；reader 每次 Execute 读一页，cursor 和 page_number 放在 Step input；writer 用 `for_one` 单一消费，按导出顺序写入，每次 Execute 写 50 条并用 offset 推进，带 heartbeat。
- 结束标记采用"最后一页带 `final=True`"的形式，属于 rubric 列出的可接受替代方案；writer 写完最后一页才 `graceful_complete`，reader `dead_end`，不会丢写。
- 超时设置正确：export Step `heartbeat_timeout` 70s、method timeout 75s，调用本身 `asyncio.timeout(65)`，可观察 async cancellation。
- Channel 用 `ChannelMap` 按 page_number//500 分片，writer 按同一规则读对应队列，顺序仍然正确；但注释里"每队列 1,000 条待处理消息的默认上限"这一说法未经核实，属于不必要的复杂度。
- 最严重的 Dex 规则问题：无明显违规。小瑕疵：writer 在完成时跨分支读取 reader 的 `RECORDS_READ` 和 `EXPORT_FINISHED` Attribute 做一致性校验，而不是让结束标记携带读数（参考答案的做法），增加了分支间耦合；另外 `Attribute.get` 在未设置时文档写明抛 `KeyError`，方案依赖 int 未设置读为 0，其自带验证（.dex/verification/results.txt）显示实际可运行。
- reader 对"非最后一页必须满 500 条"做 `force_fail`，业务上偏严格，rubric 未覆盖。
- 方案还额外处理了 2,000,000 条规模的状态预算（紧凑 JSON 键、分页存入 AttributeMap），rubric 明确不计分。
- rubric 未覆盖的好的地方：controller 使用稳定 `request_id` + `ignore_already_started` 实现幂等启动，并做了重启恢复验证。
- 若遵循 skill 中"结束标记携带汇总、Step 只依赖自身 input 和自身 Attribute"的模式，可避免跨分支 Attribute 读取。

9/9
