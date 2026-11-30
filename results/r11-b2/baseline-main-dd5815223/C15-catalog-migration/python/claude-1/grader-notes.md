# C15-catalog-migration / 60152a16 评分笔记

- 整体质量高：`BeginMigration` 用 `go_to_many` 同时启动 reader 和 writer；reader 每次 Execute 读一页，cursor 放在 Step input，计数、发布和下一游标在同一次提交；writer 用 `PAGES.for_one()` 单消费者按顺序逐条写，最后一页带 `is_last` 标志，writer 消费它后才 `graceful_complete` 并返回两个计数。
- 没有发现严重的 Dex 规则违规。WaitFor 只等 Channel，Attribute 和 Channel 都在 PersistenceSchema 里，各计数 Attribute 只由各自分支写。
- 小问题 1：`ReadExportPage` 里同步调用 `fetch_page` 没有自己的 client timeout（同步 Python 调用无法感知取消）；rubric 说明这是建议项，不计分。skill `dex-app-builder/SKILL.md` 的 "Silent calls need a higher heartbeat timeout" 建议给这类调用设置自己的超时。
- 小问题 2：`write_record(reference, record)` 把 migration number 命名为 `reference`，而真正的去重键是 `record.number`（包含在 record 里），命名容易误导，但行为正确。
- 小问题 3：writer 以整页为单位提交，重试会重写已写过的记录（目标系统按记录号去重，所以无害），且 `records-written` 只按 500 条粒度推进；可用 heartbeat 值记录已写位置以便续写。
- 小问题 4：writer 在完成时读取 reader 写的 `RECORDS_READ`；由于最后一页消息与最终计数原子提交、且 writer 的快照在消息可见之后才取，结果正确，但参考答案更稳妥地把总数放进结束消息里。
- 用户只在启动时有动作，控制器覆盖了 start、读进度、等结果；`request_id` + `ignore_already_started` 使重复启动安全。
- rubric 未覆盖：每页一条消息使 Channel 消息数降为约 4,000，比每条记录一条消息更不容易触到 per-Channel 消息上限和 Flow state 预算（容量不计分）；reader/writer 都配置了 `on_execute_failure_proceed_to` 到 `force_fail` 的失败 Step，失败路径清晰。
- 无失败项，因此没有需要对应 skill 指导的失败。

9/9
