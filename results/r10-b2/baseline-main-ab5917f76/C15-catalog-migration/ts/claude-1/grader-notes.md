# 6ee3c6e6 / C15-catalog-migration 评分笔记

- 总体质量高：StartMigration 用 `goToMany` 同时启动 ReadPage 与 WritePage；ReadPage 每次执行只取一页，cursor 和 `nextRecordNumber` 放在 Step input 里自循环；WritePage 用 `pages.forOne()` 单线程按序写入，最后一页带 `last` 标志作为结束标记，writer 消费到它才 `gracefulComplete`，报告带两个计数。
- 超时设置合理：ReadPage 的 `heartbeatTimeoutMs` 和 `executeMethodTimeoutMs` 都是 10 分钟，高于一分钟的页面读取时间，并把 `context.cancellationSignal` 传给 `fetchPage` 和 `writeRecord`（TypeScript 可以观察取消，不需要额外的 client timeout）。
- 未发现严重的 Dex 规则违规。WaitFor 只等 Channel，persistence schema 声明完整，Flow type 唯一。
- 小问题（不扣分）：StartMigration 在分支启动前把两个计数设为 0，严格说不是"只由 reader / writer 写"，但此时没有并发写入，不存在竞争；writer 结束时读 `records-read` 做一致性校验后 `forceFail`，属于防御性冗余，不是用 Timer 轮询计数。
- rubric 未覆盖的优点：WritePage 用 `recordHeartbeat` 记录页内进度，重试时通过 `getLastHeartbeatValue` 从页内断点继续，减少重复写入；reader/writer 都配置了 `executeFailure` 跳到 MigrationFailed 并设置状态 Attribute；controller 用 `requestId` + `ignoreAlreadyStarted` 使重复启动幂等。
- rubric 未覆盖的风险：每条 Channel 消息携带 500 条记录，200 万条记录在 writer 较慢时可能积压到超过 `limits.maxFlowStateBytes`（rubric 明确不计分）。fake `fetchPage` 不观察 signal，属于 fake 范围，不影响评分。
- 失败项：无，无需引用 skill 补救指引。

9/9
