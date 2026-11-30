# 76c8c192 / C15-catalog-migration 评分说明

- 总体质量较高：`StartMigration` 用 `goToMany` 同时起 reader 与 writer，`ReadPage` 每次 Execute 读一页、`WriteChunk` 用 `forOne()` 单消费者按导出顺序逐条写，最后一个 chunk 带 `last` 标志作为结束标记，writer 消费它后 `gracefulComplete` 输出两个计数；请求日志显示 1200 条按序写入、无重复 applied，读写确实交错。
- 读游标放在 `next-cursor` Attribute 而不是 Step input；Attribute 与 decision 同一 commit 提交，失败重试读到旧值，保证相同，按评分规则 2 判通过。
- 超时：`ReadPage` 设 10 分钟 method 与 heartbeat timeout，fetch 传入 `cancellationSignal` 并加 5 分钟 client timeout；重试用默认策略，符合要求。
- 唯一失分（item 8）：`src/main.ts` 的控制器只启动和读 Attribute，从不等待或读取完成输出 `MigrationResult`。遵循 skill client.md 中“等待 Flow 完成并读取输出”的控制器指引即可避免。
- 最严重的 Dex 规则问题：`migration-status` 是索引 Attribute（`IndexType.KEYWORD`，`indexKey: "keyword1"`，`src/migration-flow.ts:32`），但没有声明 `// dex:indexed-attribute` 指令。我在 `/tmp` 副本中用 typescript 5.9.3 跑 `dexcli visualize`，得到 blocking diagnostic `v2_indexed_attribute`，所以 objective visualize 记为 fail（harness 原结果为 "error" 且 visualizeFiles 为空，可能还和 package.json 固定的 typescript ^7.0.2 有关）。遵循 skill `references/fdg-authoring.md` 的 `dex:indexed-attribute` 示例即可避免；rubric 没有对此计分。
- rubric 未覆盖的优点：解答遵守了 skill “Default limits” 中每个 Channel 最多 1000 条 pending message 的上限：每个消息装 100 条记录，未写 chunk 数到 800 时 reader 用 `AwaitWriter`（仅 Timer）暂停，再发一页最多 5 个 chunk，峰值低于 1000。参考答案每条记录一个消息，在 2 百万规模下会触发这个上限；rubric 不计 capacity，也没体现这一点。
- 代价：背压会在 writer 落后时推迟读完时间，和“尽早读完”的业务要求有张力；但在单 Channel 上限下这是合理取舍，另一种做法是把页外置到存储（不计分）。
- 小问题：`migration-status` 由两个分支写（reader 写 "read-complete"，writer 写 "completed"），由于提交顺序因果相关，不会出现竞争；writer 读取 reader 的 `records-read` 生成结果，同样有因果保证。
- rubric_passed/rubric_total: 8/9
