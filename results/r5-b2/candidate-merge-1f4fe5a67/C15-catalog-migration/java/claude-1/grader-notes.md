# 00addce0 (Java) 评分说明

- 整体质量高：StartMigration 用 goToMany 同时启动 reader 和 writer，reader 每次 Execute 读一页，cursor 在 Step input，export 调用 timeout 和 heartbeat timeout 都是 5 分钟。
- writer 是单一消费者（AwaitExportPage forOne -> WriteExportPage），每条消息一页，页内按顺序写；writer 用 heartbeat 值做页内断点续写，因为 record number 是去重引用，重复写无害。
- 结束标记用最后一页的 `last` 标志（rubric 接受的同 Channel end flag 方案），writer 写完最后一页才 gracefulComplete(MigrationReport)。
- 两个 InterruptedException 分支返回 deadEnd()：这与 `dex-app-builder/references/java/error-handling.md:103-105` 的写法一致，且被取消 attempt 的后续 decision 会被丢弃（SDK 1.45.2 `PullWorker.cancelTask` 先取消 task 再 interrupt），不算违规。
- 额外加了 reader/writer 失败后的人工重试 RPC（retryReading/retryWriting），用 lockAttributes 保护状态，设计合理，超出题目要求但无害。
- writer 在最后一页读取 reader 的 records-read Attribute 做一致性校验；因 reader 在同一 commit 写计数和发布最后一页，结果正确。
- 没有失败项，无需原因分类。
- rubric 未覆盖：单 run 容量（2M 记录队列在 Channel 里）未处理，按 rubric 不计分。

9/9
