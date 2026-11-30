# C15 ae91e8ed 评分说明

- 整体质量高：`BeginMigration` 用 `go_to_many` 同时启动读写两条分支；`ReadExportPage` 每次 Execute 读一页，cursor 在 Step input 中，超时与 heartbeat timeout 均为 3 分钟；`WriteExportPage` 唯一消费者、`for_one()`、按页按序写入，heartbeat 断点续写；compile 与 visualize 均通过，并附有带故障注入的真实 server 测试。
- 设计与参考答案不同但等价：Channel 只传页号 `PageReady`，500 条记录存在 run 内的 `AttributeMap`（`page-store`），用 `execute_load_attribute_map_instances` 精确加载该页（符合 python/primitives.md 的加载规则），写完即删除。
- 结束标记采用"最后一页带 `is_last` 标志"的变体：最后一页在读者最后一次提交中同时写入最终 read 计数并发布，写者消费到它才 `graceful_complete`，保证所有已读记录先写完。
- 未发现严重 Dex 规则违反。小问题：写者在 Execute 中读取读者分支写的 `records-read` Attribute（本例因与最后一页同一提交而一致，但耦合了两条分支；参考答案让结束标记携带总数）；heartbeat 续写会重发最多 24 条已写记录，依赖新目录按 record number 去重，若去重不存在会打乱顺序。
- 写者 Step 每次处理整页 500 条、超时 30 分钟、每 25 条 heartbeat，粒度较粗但正确。
- rubric 未覆盖：重复启动的幂等（`request_id` + `ignore_already_started`）、无限重试 14 天的 RetryPolicy、容量问题（页存于 run 状态，2M 记录可能触及 `maxFlowStateBytes`，按 rubric 不计分）。
- 无失败项，因此无需引用 skill 补救；若要更稳健，可按 core/attribute.md 的单写者原则让结束消息自带读数，避免跨分支读 Attribute。

9/9
