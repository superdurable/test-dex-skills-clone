# C15 cd0186f2 评分说明

- 整体质量高：OpenMigration 用 `goToMany` 同时启动 reader 和 writer；reader 每次 Execute 读一页，page cursor 放在 Step input；writer 用 `forOne` 单消费者按导出顺序逐条写入，写入传 record number；end marker 由 reader 最后一次执行在同一 Channel 发布，writer 消费到后 `gracefulComplete` 输出两项计数。compile 和 visualize 都通过。
- 超时和取消正确：`ReadExportPage` 的 `executeMethodTimeoutMs` 和 `heartbeatTimeoutMs` 都是 90s，高于一分钟；`cancellationSignal` 传给 export 和 catalog 调用。writer 每条记录 heartbeat，并用 `getLastHeartbeatValue` 作为重试检查点续跑，符合 core/step.md 的"heartbeat value 是 retry checkpoint"。
- 最严重的 Dex 规则问题：Channel 消息只带页号，页内容放在 Worker 本地磁盘的 `PageSpool`（src/page-spool.ts）。rubric 把"页放在 run 外的持久存储里"列为可接受、不计分的替代方案，所以不扣分；但这个存储是单个 Worker 的本地目录，正确性依赖所有 Worker 共享同一块盘（README 自己也只假设单 Worker）。Worker 主机丢盘或扩成多台 Worker 时，writer 读不到页，run 会失败。core/data-handling.md 写着"Default to Dex state"和"Large size alone does not require a separate store"；要用外部存储，就应该选共享、持久的存储，并写清楚它和 Dex 的权威边界。
- rubric 没覆盖到的好处：controller 用 `requestId` + `ignoreAlreadyStarted` + `IdReusePolicy.DISALLOW` 让重复 start 幂等；结束时还核对读写计数是否一致；`RemoveWrittenPage` 在写入计数提交后才删页。
- rubric 没覆盖到的小问题：`ReadExportPage` 在 Execute 里读 `recordsRead` 和 `migration` Attribute（只由本分支或启动 Step 写，没有竞争），可以接受，但计数放进 Step input 会更简单。另外 `forceFail` 分支在页已写入 spool 之后才执行，失败的 run 会留下孤儿文件。
- 没有失败项，不需要指向避免失败的 skill 指引。按 data-handling.md 的 Dex-first 原则可以避免本地 spool 带来的部署限制。

9/9
