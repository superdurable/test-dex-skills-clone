# 28dfac4f / C15-catalog-migration 评分说明

- 整体质量：编译和 `dexcli visualize` 都通过；读写并行、按页游标推进、单一写者按顺序写、读写计数 Attribute、完成输出和 controller 都正确，代码细致（重试复用已暂存页、锁配对防丢唤醒、写入中 heartbeat）。
- 最严重的 Dex 规则问题：读者把记录写进 Worker 本地 SQLite（`page_spool.py`，`--state-dir .catalog`），Channel `EXPORT_ADVANCED` 只传 `None` 唤醒信号。记录这一正确性数据不在 Dex 状态里，也不在多 Worker 共享的持久存储里；`WriteCatalogBatch` 被派到另一台 Worker 或磁盘丢失时会报 `missing staged records` 并耗尽重试，旧系统停机后无法补救。README 自己承认"replacement workers use the same spool path and disk"。这违反 skills 的 "Default to Dex state" 和 "Keep durable state in Dex; sticky routing does not promise the same process"（`core/data-handling.md`、`core/application.md`），因此第 1 项判失败。
- 第 5 项用 `EXPORT_FINISHED` + 读计数与 end marker 等价：最后一次 `PublishExportProgress` 原子提交两者，只有写者在追平后完成，无 Timer、无竞态，按替代机制判通过。第 3 项不是逐条消息 `ForOne`，但写者唯一且按 position 顺序写，判通过。
- 设计过度复杂：信号去重（`size()==0` 才 publish）+ 共享锁的条件变量模式，可以直接用 skills 的 "Drain internal Channels" 模式（记录或页面进 Channel、end marker、写者 `ForOne`）替代；若担心 64 MiB 状态上限，应使用真正持久的共享存储并在消息里带引用。
- rubric 没覆盖的：`RECORDS_WRITTEN` 每 25 条才检查点一次，馆员看到的已写数有滞后（README 有说明）；SQLite 调用经 `asyncio.to_thread` 阻塞且不可取消，但是本地快速调用，影响小；导出 fetch 是 async 协程，可被取消，无需单独客户端超时。
- 遵循 skills `core/patterns.md` 的 "Drain internal Channels" 和 `core/data-handling.md` 的 "Default to Dex state" 即可避免第 1 项失败。

rubric_passed/rubric_total: 8/9
