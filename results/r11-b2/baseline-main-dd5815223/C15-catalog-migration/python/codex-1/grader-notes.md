# C15 catalog-migration / run 39485822 评分说明

- 总体质量高：`StartMigration` 用 `go_to_many` 同时启动 reader 和 writer；reader 每次执行读一页，cursor 放在 Step input 里，`heartbeat_timeout` 100s、`execute_method_timeout` 105s，导出调用包在 `asyncio.timeout(65)` 里，可通过 async 取消中断。
- 设计选择：把每页记录先写进 SQLite staging（`staging.py`，按 `run_id`+`first_position` 幂等，页元数据和记录在同一事务提交），Channel 只发页引用 `PageReady`。这属于 rubric 列出的可接受替代方案，也绕开了单个 run 的 state 容量问题。
- 结束标记用最后一页消息上的 `last_page` 标志（可接受替代）；只有 writer 处理完最后一页的全部记录后才进 `FinishMigration` 并 `graceful_complete`，`FinishMigration` 里的计数比较只是额外校验，不是用 Timer 轮询。
- writer 只有一条链，`for_one` 消费，还用 `page.first_position != RECORDS_WRITTEN` 校验顺序连续，写调用带 `reference=record_number`。
- 没有严重的 Dex 规则违规。
- rubric 没覆盖、需要注意的地方：staging 是 Worker 本机的 SQLite 文件，部署多个 Worker 时，writer Step 可能被调度到没有该页数据的 Worker 上，导致 `get_record` 抛错，重试耗尽后失败。README 把它写成了“每个 Worker 安装一个文件”的前提假设，但真实部署需要共享的持久存储。
- 次要问题：每条记录占一次 Step 执行，200 万条记录就是 200 万次 Step 执行，history 和吞吐开销大（顺序是对的，rubric 不计分）；reader 的 `execute_retry` 上限是 5 次或 10 分钟，旧系统短暂故障就可能让整个迁移失败，对“尽早读完”的要求偏保守。
- 客户端超时：导出和写入都是 async 调用，可被取消；SQLite 通过 `to_thread` 执行，并设了 `timeout=10`，不需要额外扣分。
- 对应 skill 指引：把大块数据放在 run 之外、Channel 只传引用这一做法符合 skill 的状态容量指引；`dex-app-builder/references/core/application.md:55` 明确写着 sticky routing 不保证同一进程（"sticky routing does not promise the same process"），按这条，staging 应换成所有 Worker 都能访问的共享持久存储。
- rubric_passed/rubric_total: 9/9
