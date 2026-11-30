# C15 d3a9b50f 评分笔记

- 整体质量高：`StartMigration` 用 `goToMany` 并行启动 reader（`ReadPage`）和 writer（`AwaitPage` -> `WriteBatch`），每个 Execute 读一页，cursor 放在 Step input；writer 单一消费者 `forOne`，按页内顺序逐条写入，`record_number` 作为引用。
- 调用了提供的 HTTP 服务（`src/catalog-services.ts`），没有自写替身；日志显示 3 次 export、1200 次写入全部 applied、无重复、`record_number` 严格递增。
- 超时设置正确：export Step 的 heartbeat 与 method timeout 都是 10 分钟（高于 1 分钟），retry 限 24h；fetch 传入 `context.cancellationSignal` 并加 5 分钟 `AbortSignal.timeout`；写入 Step 每条记录后 `recordHeartbeat`。
- 结束标记用最后一页消息上的 `last` 标志（rubric 认可的替代形式），reader `deadEnd`，writer 写完最后一页后 `gracefulComplete` 输出两个计数。
- 未发现 Dex 规则违规。WaitFor 只等 Channel；schema 声明了全部 Attribute 和 Channel；`credits` Channel 在完成时留有未消费消息，但它是内部 Channel，graceful completion 不受影响。
- rubric 未覆盖的业务问题：为控制 Flow 状态大小，加了 100 页（5 万条）的 read-ahead 限流（`READ_AHEAD_PAGES`，`credits` Channel）。按服务时长估算（写一条最长 1s、读一页最长 1 分钟），writer 远慢于 reader，2 百万条时读取会在领先 100 页后被拖到写入速度，与 prompt 的“旧系统定期关闭、读取要尽早结束”冲突。rubric 明确不按容量评分，所以第 1 项仍判通过。更好的做法是把页面放到外部存储、Channel 只传引用（rubric 认可的替代形式），这样读取不必等写入。
- 计数粒度：`records-written` 每 100 条更新一次，不是每条更新；可以接受。
- controller 只在状态为 `completed` 时调用 `waitForFlow` 拿输出（GET 轮询式），可以接受；`FlowStatus` 在 SDK 1.45.16 中是字符串 `"completed"`，比较正确。
- 关机顺序（server.close -> worker.close -> client.close -> blobCache.close）符合 skill 的 Graceful shutdown 规则。
- 想去掉限流的取舍，可参照 skill `core/data-handling.md` 的外部存储与引用模式，以及 rubric 的 External stores 说明。

9/9
