# C15 d1481af5 评分说明

- 整体质量高：Java，compile 和 visualize 均 pass；`StartMigration` 用 `goToMany` 同时启动 reader（`FetchPage`）和 writer（`AwaitPage` + `WriteRecord`），每次 Execute 读一页，cursor 在 Step input 中，写入每次一条且带 `record_number`。
- 排序机制与参考不同：用 `ChannelMap page-ready`，以页序号为 key，writer 按 key 递增 `forOne`，而不是单个 FIFO Channel。单 writer、逐 key 消费，保证同样的导出顺序，按 rubric 第 2 条判为等价设计。服务日志 2400 次 applied 写入严格递增，21 次 duplicate 无重复生效。
- 结束标记由 reader 最后一次 Execute 发布到下一页 key，writer 只有消费到它才 `gracefulComplete`，并输出 `Counts`；导出重试耗尽时 `ExportFailed` 发布带失败信息的标记，writer 写完已暂存页后再 `forceFail`，这是 rubric 未覆盖的加分点。
- 超时：export Step 的 method timeout 和 heartbeat timeout 均为 90s（大于一分钟），`maximumAttempts(8)` 有界；Java 阻塞调用有 `HttpClient` 75s 请求超时，符合推荐。
- 没有发现 Dex 规则违规。
- rubric 未覆盖的风险：页数据暂存在 Worker 本地磁盘（`PageSpool`，`.migration-data/pages`），Flow 只持有页序号引用。按评分规则 6 视为外部存储的本地替身；但多台 Worker 主机时，`WriteRecord` 若被另一台主机拉取会找不到页文件，README 只要求替换 Worker 使用同一目录。生产应换成共享存储（如对象存储）。
- writer 在完成时读取 reader 的 `records-read` Attribute 做计数比对，只读不写，不违反单写者规则；参考做法是在结束标记里携带总数。
- 若有失败可参考的 skill 指引：本次无失败项。
- 9/9
