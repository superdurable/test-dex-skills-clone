# C15-catalog-migration / 1f6e0b27 评分笔记

- 整体质量高：`StartMigration` 用 `goToMany` 同时启动 reader 和 writer；`ReadExportPage` 每次 Execute 读一页，cursor 放在 Step input 里，publish、计数和 `goTo` 在同一次提交；`WriteCatalogPage` 是唯一的 `forOne` 消费者，按顺序逐条写入；writer 收到带 `last=true` 的页后用 `gracefulComplete({recordsRead, recordsWritten})` 结束 run。
- 超时设置正确：export Step 的 `executeMethodTimeoutMs` 和 `heartbeatTimeoutMs` 都是 3 分钟，并把 `context.cancellationSignal` 传给 `fetchPage`；writer 每 25 条记录发一次 heartbeat。
- 没有严重的 Dex 规则违规。最值得注意的一点：reader 在最后一页返回 `gracefulComplete()`，而不是 `deadEnd()`。按 skills `core/step.md` 的 Step decisions 表，GracefulComplete 只结束本分支并请求完成，要等所有分支停下，所以 writes 不会丢。但这个写法依赖对 graceful 语义的正确理解；参考答案用 `DeadEnd` 更直观。
- 次要问题：writer 在 Execute 里读 reader 分支写的 `records-read` Attribute 来核对 read == written，再 `forceFail`。值是一致的，因为最后一页和最终计数在同一次提交里，但这个核对是多余的跨分支读；参考答案把总数放进 end marker。
- 次要问题：写入的 reference 是 `<migrationNumber>:<recordNumber>`，不是题目说的纯 record number；它仍然稳定且包含 record number，判为通过。
- rubric 没覆盖的好处：重试耗尽后通过 `ExecuteFailure.proceedTo(FailMigration)` 记录 `migration-status=failed`；controller 的 start 用 `requestId` 和 `ignoreAlreadyStarted`，可以安全重试。
- rubric 没覆盖的风险：每条 Channel 消息是一整页（500 条），writer 中途失败时整页重写，靠 catalog 去重保证正确；容量问题（`limits.maxFlowStateBytes`）按 rubric 不计分。
- 没有失败项，无需引用 skill 指引来补救。

9/9
