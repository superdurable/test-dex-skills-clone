# C15 grader notes (60df37eb)

- 整体质量：高。`CatalogMigration` 用 `go_to_many` 同时启动 reader（`ReadPage`）和单一 writer（`AwaitPage` + `WriteRecord`），一页一条 Channel 消息、cursor 在 Step input，最后一次 reader execution 在同一 Channel 上发 end marker，writer 消费 marker 时 `graceful_complete` 带两个计数。compile 和 visualize 均 pass，SDK API（`AsyncWorker.wait_pull_registered`、`IdReusePolicy.DISALLOW`、`LongPollTimeoutError`）在 1.45.17 中存在。
- 最严重的 Dex 规则问题：无明确违规。Attribute 的 read-modify-write（`READ`、`WRITTEN`）各只在一个串行 branch 内发生，不需要 lock；`AwaitPage` 读 `READ` 时 reader 已在同一 commit 里写完最终值。
- rubric 未覆盖的问题（不计分）：`WriteRecord` 的每次 Step input 都带整页 500 条记录（migration.py:98），一页写 500 次就复制 500 次整页，历史大小按页内记录数平方增长，2 百万条时 history 体积很大；参考答案一条记录一条消息没有这个问题。
- rubric 未覆盖的问题（不计分）：两个 Step 都设 `maximum_attempts=5`、`total_duration=10min`（migration.py:54,90），耗尽即整个 Flow 失败；加上 `IdReusePolicy.DISALLOW`（app.py:63），同一 migration number 无法重启，旧系统关停前的读取窗口可能因此浪费。没有失败后的恢复路径。
- rubric 未覆盖的优点：校验 cursor 单调、页大小和 2 百万上限（migration.py:58-62）；start 用稳定 `request_id` + `ignore_already_started` 做幂等重试；Flow ID 用 hash 避免非法字符；`wait` 有有限 long-poll 超时并可重复。
- 可避免问题的 skill 指引：skill 没有直接限制 Step input 大小的规则；照参考的 drain-channels 模式每条记录发一条 Channel 消息即可避免历史膨胀。`core/step.md:177` 的 Execute 重试耗尽后转到 recovery Step 的指引，可补上失败恢复路径。

9/9
