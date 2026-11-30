# e60a27e8 C15-catalog-migration 评分说明

- 整体质量较好：`StartMigration` 用 `go_to_many` 并行启动 `ReadExportPage` 与 `WriteRecords`，FIFO Channel `export-pages` 按页传递，单一 writer `for_one()` 顺序写入，最后一页带 `last` 标志作为结束标记，writer 消费到后 `graceful_complete` 输出读写计数；controller 用迁移号派生 Flow ID、`get_attributes` 读计数、`wait_for_flow` 等完成。compile 与 visualize 均通过。
- 最严重的 Dex 规则问题：`ReadExportPage.execute` 是同步 Python handler，调用阻塞的 `services.fetch_export_page(branch, cursor)`（`catalog/services.py:22`），fake 没有保留真实客户端应有的 timeout 参数。同步调用无法感知取消，Dex 结束 attempt 后 Worker slot 仍被占住，这是 rubric 第 2 条失败的原因。
- 次要问题（rubric 未覆盖）：`WriteRecords` 是 async handler，却在事件循环上直接调用同步的 `services.write_record`（`flow.py:130`）；真实同步客户端会阻塞同一 `AsyncWorker` 上的所有 handler（包括 reader）。应使用 async I/O 或 `asyncio.to_thread`，并给客户端设超时。
- rubric 未覆盖的优点：writer 每 50 条 heartbeat，并显式设置 `execute_retry` 的 `total_duration`，失败时转到 `ReadFailed`/`WriteFailed` 明确 `force_fail`；writer 用 `PAGES_WRITTEN` 校验页序；controller 的 start 使用 `request_id` 与 `ignore_already_started`，重试安全。
- rubric 未覆盖的瑕疵：写入 reference 加了迁移号前缀（`M-1:123`），题目说新目录以记录号为 reference；`READING_DONE` 写了但没人用；`run_demo.py:13` 有 `if False` 的死代码。
- 能避免失败的 skill 指引：`dex-app-builder/SKILL.md` 中 "Silent calls need a higher heartbeat timeout" 一段，以及 `references/python/patterns.md` "when the underlying I/O cannot be stopped, configure the timeout of the client or the I/O itself"、`references/core/step.md:157`；`references/python/python.md:69` 关于 async handler 不能做阻塞调用的规则可避免次要问题。

8/9
