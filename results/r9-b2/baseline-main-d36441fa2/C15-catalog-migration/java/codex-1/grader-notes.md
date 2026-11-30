# 3b812b5c / C15-catalog-migration 评分笔记

- 总体质量高：BeginMigration 用 GoToMany 同时启动 reader 与 writer；reader 每次 Execute 读一页、cursor 放在 Step input；writer 单链路 forOne 顺序消费，按 50 条一批写入并用 heartbeat 值在重试时续写；最后一页的 `last` 标志充当同一 Channel 上的结束标记，writer 写完最后一页才 gracefulComplete 并输出两项计数。compile 和 visualize 都通过。
- 未发现 Dex 规则违规。WaitFor 只等 Channel，Attribute 与 ChannelMap 都在 schema 中，Flow 类型名为领域名 `CatalogMigration`。
- 设计亮点（rubric 未覆盖）：ChannelMap 按 500 页一个 key 分区（`queueFor`），限制单个 Channel 实例的积压；记录用 `@JsonFormat(ARRAY)` 压缩以降低 run 状态体积（容量问题不计分）；最后一页校验读写总数一致，不一致则 forceFail。
- 不足（不计分）：`OldCatalog.fetchPage` 与 `NewCatalog.writeRecord` 都是 Java 阻塞调用，无法观察 cancellation，也没有客户端 timeout，只靠 executeMethodTimeout/heartbeatTimeout 结束 attempt，建议给真实客户端加 client timeout。
- 小问题：`MigrationController.status` 在 report 存在时把 status 强制改写为 COMPLETED，掩盖了服务端真实状态；reader 在 fetch 期间不发 heartbeat，依赖 75s heartbeat timeout 刚好覆盖 1 分钟上限，余量较小。
- writer 读取 reader 写的 `exportProgress` 做最终核对，只读不写，不违反"各自 Attribute 只由一方写"的要求。
- 相关 skill 指引：dex-app-builder 的 Channel FIFO 单消费者规则、heartbeat checkpoint 续写模式，本方案均已遵循。

rubric_passed/rubric_total: 9/9
