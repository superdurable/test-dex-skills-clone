# C15 run 91fa3afa 评分说明

- 整体：结构清晰，compile 与 `dexcli visualize` 均通过。读写两条分支由 `go_to_many` 并行启动；reader 每次执行读一页、cursor 放在 Step input 里；writer 是唯一的 `for_one` 消费者，每个 Step 只写一条记录；最后一页用 `final` 标志作为结束标记；两个计数 Attribute 各自只由一个分支写入；Controller 完整。
- 最严重的 Dex 规则问题：页面里的记录放在 Worker 本地的 SQLite 文件（`spool.py`，`controller.py:118` 的 `state_dir/export.sqlite3`），Channel 只传 `PageReady` 通知。`WriteCatalogRecord`（`migration.py:164`）从本地磁盘读记录，如果 Flow 被调度到另一个 Worker 或另一台机器，就会抛 `RuntimeError("Spool lost record ...")`，重试用完后整个 run 失败。README 也明确假设"replacement Worker runs on the same host"。这违反了 `dex-app-builder/SKILL.md:315` 的 "No state on one Worker"，rubric 规定这种情况记在第 1 项，所以第 1 项判 fail。
- 如果遵守 SKILL.md:315，就应该把记录直接发布到 Channel（参考答案的做法），或者存到所有 Worker 都能访问的持久存储里，这样第 1 项可以避免失分。
- rubric 没覆盖的优点：用 `ChannelMap` 按 1000 页分桶，避开了单个 Channel 的数量限制，同时保持顺序；README 主动考虑了 `maxFlowStateBytes` 的容量问题（只是解决方式选错了）；reader 对页大小和 200 万条上限做了 `force_fail` 校验；`FinishMigration` 会再核对一次计数是否一致。
- rubric 没覆盖的缺点：`AwaitExportPage` 用 `StepRef("FinishMigration")` 字符串引用，其他地方都用类引用，风格不统一；每条记录一个 Step 执行，200 万条就是 200 万次 Step（参考答案也是这样，不扣分）；Controller 的 `wait` 最长只能等 60 秒。
- 超时：export 调用用 `asyncio.timeout(65)`，可以被异步取消，heartbeat 和 method timeout 都设成 90s，符合要求。
- 8/9
