# C15 catalog-migration / 082aaa59 评分笔记

- 总体质量高：`BeginMigration` 用 `goToMany` 同时启动 `ReadPage` 与 `WritePage`；读端每次 Execute 取一页，游标在 Step input，heartbeat/method timeout 5 分钟，并把 `context.cancellationSignal` 传给 `fetchPage`；写端单一 `forOne` 消费者按页内顺序逐条写入，带 `recordNumber`；最后一页带 `last=true` 作为结束标记，写端消费后 `gracefulComplete` 输出两项计数。compile 与 visualize 均通过。
- 最严重的 Dex 规则问题：无评分项失败。较弱点是写端 Step 设置：`heartbeatTimeoutMs` 60s，但每 25 条才 `recordHeartbeat`，单次写入超时 30s；若新目录写入稍慢（>2.4s/条），heartbeat 会超时，整页重试，可能反复重试直到 5 次耗尽后进入 `FailWriting`。`executeMethodTimeoutMs` 10 分钟对 500 条写入也偏紧。写入幂等所以不会出错，但有无谓失败风险。
- `migration-status` Attribute 由读、写两个分支都写（`reading-finished` / `completed` / `failed`），属于多分支写同一 Attribute；因 Channel 顺序保证，实际不产生错误覆盖，rubric 也未评分，但不符合"每个 Attribute 只由一个分支写"的习惯。
- rubric 未覆盖的优点：读端永久失败经 `ExecuteFailure.proceedTo(StopReading)` 发送带 `readError` 的结束标记，写端先写完已读记录再 `forceFail`，不丢已读数据；写端永久失败进入 `FailWriting`；controller 启动使用 `requestId` + `ignoreAlreadyStarted`，重复启动安全。
- rubric 未覆盖的缺点：写端计数按页提交，`records-written` 粒度为 500；每页一条消息时写端重试会重写整页（幂等可接受）；容量（200 万条排队于 Channel）不评分。
- 若遵循 skills 中 Step 选项与 heartbeat 指引（heartbeat 间隔应明显小于 heartbeat timeout，并按最慢调用估算），可避免写端 heartbeat 配置风险；遵循"每个分支写自己的 Attribute"可避免 `migration-status` 被两个分支共享。
- 读端 `fetchPage` 可观察 `AbortSignal`，无需额外客户端超时。

9/9
