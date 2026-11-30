# 1f66c269 (TypeScript) 评分说明

- 整体正确且紧凑：BeginMigration goToMany 启动 reader 和 writer；reader 每次 Execute 读一页，page cursor 在 input，timeout/heartbeat 75 s（高于一分钟，但余量偏小）。
- writer 单一消费者 AwaitExportPage(forOne) -> WriteCatalogPage，页内按顺序写，每条记录 heartbeat；整页成功后才加 records-written，重试会重写本页已写记录，靠 record number 去重无害。
- 独立 end marker 在最后一页后同一 commit 发布，reader deadEnd，writer 消费 marker 才 gracefulComplete({read, written})。
- Flow ID 用 migration number 的 sha256，属于“由 migration number 派生”，可读性差但通过。
- controller 每条命令都启动一个 Worker，演示用法略怪，不影响评分。
- 没有失败项，无需原因分类。

9/9
