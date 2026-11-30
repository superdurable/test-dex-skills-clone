# C15 grader notes (557a396e)

- 整体质量高：StartMigration 用 goToMany 同时启动 reader 与 writer；reader 每次 Execute 读一页，cursor 和 pageIndex 在 Step input 中，heartbeatTimeoutMs 80s、executeMethodTimeoutMs 90s，传入 cancellationSignal；writer 单链 forOne 顺序消费，按 record number 写入，最后一页带 last 标志作为结束标记，gracefulComplete 输出两个计数。compile 与 visualize 均通过。
- 设计选择：页内容写到 worker 本地文件 spool（src/export-spool.ts），Channel 只传页引用；ChannelMap 按 pageIndex/500 分区以控制单个 Channel 的消息数。这属于 rubric 允许的“外部持久存储 + 引用”方案，并规避了 64 MiB 活动状态问题（capacity 不计分）。
- 最严重的问题（非 rubric 失败项）：spool 是 worker 本地磁盘，不是共享持久存储。多 worker 或换机重启时 writer 可能读不到 reader 写的页，spool.load 会抛错，耗尽重试后 Flow 失败。README 只说明“保持 Worker 可访问”，没有把它定为共享存储要求。
- writer 一次 Execute 写一整页（最多 500 条），executeMethodTimeoutMs 设为 2 小时，靠 heartbeat 值在页内续写，设计合理；但 records-written 只在页边界推进，馆员看到的已写数量粒度为 500 条（README 已说明）。
- writer 在最后一页读取 reader 的 records-read 和 export-complete Attribute 做核对；它们和最后一条消息在同一次提交写入，无竞态，但这会让 writer 依赖 reader 的状态。参考答案用结束标记携带总数来避免这种依赖。
- rubric 未覆盖的点：外部 spool 的共享性和可用性、计数粒度、对非末页必须正好 500 条的严格校验（导出不满足时直接 forceFail）。
- 若遵循 skills：把外部存储描述为所有 Worker 共享的持久存储（或像参考答案那样每条记录一条消息），即可消除本地 spool 风险。
- rubric_passed/rubric_total: 9/9
