# C15 grader notes (run 5e51897c)

- 总体质量：高。`BeginMigration` 用 `go_to_many` 同时启动 reader（`ReadExportPage`）和 writer（`AwaitExportPage` -> `WriteCatalogRecord`），中间用 `export-pages` Channel 连接；reader 每次 Execute 读一页，offset 在 Step input 里；writer 单消费者 `for_one()`，每页内逐条按 index 写，每写一条就提交 `records-written`。
- 结束语义正确：reader 最后一次 Execute 在同一个 decision 里发布最后一页和 `end=True` 标记再 `dead_end`，writer 消费到标记才 `graceful_complete`，输出带两个计数。
- 超时：export 和 write 都设了 75s method timeout 和 75s heartbeat timeout，外加 65s `asyncio.wait_for`，满足一分钟以上的要求；retry 有 `total_duration=8min`。
- 最严重的 Dex 规则问题：无明确违规。小问题：`WriteCursor` 每次 GoTo 都携带整页 500 条记录，同一页在 history 里被复制约 500 次，存储开销大（不影响正确性，rubric 没覆盖）。
- 偏离业务描述：新 catalog「接受 record number 作为 reference」，但解答传的是 sha256(migration_number, record_number) 作为 reference（record 对象本身也带 number）。去重仍然确定，按 rubric 判 pass，但与题目给定的外部接口不完全一致。
- `BeginMigration` 在 fork 之前把两个计数初始化为 0，没有并发写，不算违反单写者规则。
- writer 在完成时读取 reader 拥有的 `records-read` Attribute；因为标记和最终计数在同一 decision 里提交，读到的是最终值，正确。参考答案用标记携带总数，更解耦。
- 额外加了 `MAX_RECORDS`/page size/offset 合法性检查用 `force_fail` 失败，业务上合理但属于自加约束。
- rubric 未覆盖：Channel 积压的容量（README 提到了需要按 4,000 页 backlog 规划容量，好）；controller 的 start 用 request_id + IdReusePolicy.DISALLOW 做幂等启动，好。
- 无失败项，因此无需引用 skill 指导来避免失败。

rubric_passed/rubric_total: 9/9
