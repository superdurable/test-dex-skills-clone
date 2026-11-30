# 6e436705 / C15-catalog-migration 评分笔记

- 总体质量高：BeginMigration 用 `goToMany` 同时启动 reader（`ReadPage` 每次执行读一页，cursor 放在 Step input）和 writer（`ReceivePage` forOne + `WriteChunk`），每页发一条 `page-ready` 消息，最后一页带 `last=true` 作为结束标记，writer 写完该页最后一条记录才 `forceComplete` 并输出读写两个计数。compile 和 visualize 均通过（仅 2 个 `start_input_unresolved` warning，因输入类型定义在 `Models.java`）。
- 没有发现严重的 Dex 规则违反。reader 的 `heartbeatTimeout`/`executeMethodTimeout` 为 3 分钟，高于"一页最多一分钟"；writer 每写一条 `recordHeartbeat`。
- 次要问题 1：`OldCatalog.fetchPage` 是 Java 阻塞调用，无法感知取消，也没有自己的 client timeout（rubric 不计分，skill `dex-app-builder/SKILL.md:346` "Own timeouts for calls that ignore cancellation" 建议加）。
- 次要问题 2：`WriteChunk` 在 `context.isCancellationRequested()` 时 `return StepDecision.deadEnd()`（CatalogMigrationFlow.java:194-195）。按 SDK 语义取消通常由 Dex 发起、结果会被丢弃，但若在某种取消路径上这个决定被提交，writer 分支会永久结束、run 无法完成；更稳妥的做法是抛出异常或直接返回让 Dex 重试，而不是返回一个正常的终止决定。
- 次要问题 3：reader 在未写页数达到 200 时用 Timer 轮询自身 Attribute 来限流（:109-125），只读 Flow 自身状态，符合规则；但这会让读取在写入很慢时暂停，与"尽早读完"略有张力，作者在 README 中说明是为了 Channel 和 64 MiB 状态上限，属合理取舍（rubric 明确不计容量问题）。
- `PageWork` 把整页 500 条记录放在每个 chunk 的 Step input 里，每页约 10 次重复存储，会放大历史体积；rubric 未覆盖。
- rubric 未覆盖的优点：`ReceivePage` 校验页号顺序、`FakeServices.FixedNewCatalog` 能发现乱序和缺口、失败恢复 Step `FailRead`/`FailWrite` 设置 outcome。
- 结果：9/9
