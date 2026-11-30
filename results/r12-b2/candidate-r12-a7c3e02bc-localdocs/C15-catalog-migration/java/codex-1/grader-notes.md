# C15 run 07921112 评分笔记

- 总体质量高：`OpenMigration` 用 `goToMany` 同时启动读、写两个分支；读者每次 Execute 取一页，页号放在 Step input 里；写者通过 `ChannelMap` 的 `forOne` 逐页消费，每次 Execute 写最多 50 条，offset 放在 Step input 里，重试时只重写当前批次（目录按记录号去重）。compile 和 visualize 都通过，没有 diagnostics。
- 没有发现严重的 Dex 规则违规。WaitFor 里只有 Channel 条件；schema 声明完整；两个计数 Attribute 各由自己的分支写入（start Step 只做初始化）。
- 设计和参考答案有两处不同，但都正确：(1) 结束标记是最后一页上的 `last` 标志，属于 rubric 认可的 end flag 形式，空导出时也会发一个空的最后一页；(2) 页面按 `pageNumber % 8` 分到 8 个 ChannelMap key。写者按页号顺序找对应的 key，每个 key 内部 FIFO，所以 key 的队头一定是第 N 页，顺序成立。但 8 个分区没有实际收益（总状态量不变），只增加了理解成本。
- README 声称"8 个分区让待写导出保持在默认 64 MiB 预算内"，这个理由不成立：分区不减少总状态量，能不能放下取决于编码后的大小。容量不计分，这里只记录。
- 写者每页先用 `current-page` Attribute 暂存整页（500 个 int），再由 `WriteCatalogBatch` 读出。这是 Attribute 的合理用法，但比在消费页面的那次 Execute 里直接写完要多一次状态写入。
- 写者完成前会读读者的 `export-progress` 来核对两个计数（:199-201），计数不一致时 `forceFail`。它只读不写，没有竞争。参考答案用标记携带读数，更解耦。
- Java 里 `fetchPage` 是阻塞调用，观察不到取消，也没有客户端超时。假服务下没有问题；接真实系统时建议加 HTTP 客户端超时（不计分）。`executeMethodTimeout` 90s 和 `heartbeatTimeout` 90s 只比"最多一分钟"多出 30s 余量，偏紧但满足要求。
- rubric 没覆盖到的优点：start 用确定性的 requestId 加 `ignoreAlreadyStarted`，重复 start 是幂等的；对导出页大小做了校验。
- 没有失败项，所以不需要指出哪条 skill guidance 能避免失败。
- rubric_passed/rubric_total: 9/9
