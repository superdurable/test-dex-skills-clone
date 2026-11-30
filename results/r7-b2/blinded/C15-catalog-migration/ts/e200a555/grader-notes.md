# C15 e200a555 评分笔记

- 总体质量：高。`CatalogMigration` 用 `goToMany` 同时启动 reader（`ReadExportPage`，每次 Execute 读一页，页号在 Step input 中）和唯一 writer（`AwaitExportPage` 用 `forOne` 取一页，`WriteCatalogRecord` 逐条写），结构与参考设计一致。compile 与 visualize 均 pass。
- 结束语义正确：最后一页消息带 `end: true`（rubric 认可的 sentinel 变体），整页恰为 500 的倍数时多读一次空页并发空的 end 消息；writer 写完 end 页才 `gracefulComplete({read, written})`，reader 只 `deadEnd`。
- 计数：`records-read` 只由 reader 写，`records-written` 只由 writer 写，单写者 read-modify-write 不需要锁；writer 完成时读取 reader 的 Attribute，此时 reader 已与 end 消息同一提交写完计数，结果正确。
- 最严重的 Dex 规则问题：未发现严格违规。
- rubric 未覆盖的隐患 1：`WriteCatalogRecord` 的 Step input 每次都携带整页 500 条记录（`src/migration.ts:62`），每页被复制约 500 次进 history，200 万条时 payload 与 history 放大严重；参考设计用每条记录一条消息避免这一点。
- 隐患 2：`fetchPage` 内部 `AbortSignal.timeout(60000)` 恰等于“最长一分钟”，没有余量，一次正好一分钟的导出会被中断并重试；Step 层 75s/70s 的超时满足 rubric，故 item 2 判 pass。
- 隐患 3：controller 的 `wait` 默认 120s，对 200 万条规模只适合演示（README 已说明超时不取消迁移）；Flow ID 用 sha256 派生，可用但不便人工识别。
- 若遵循 skill 中 “Long-running Steps set their time budget”（给外部调用留余量）以及 data-handling 中保持 payload 小的指导，可避免上述隐患 1、2。

9/9
