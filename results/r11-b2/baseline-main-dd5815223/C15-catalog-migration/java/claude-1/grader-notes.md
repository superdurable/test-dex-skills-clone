# 10eec1f5 / C15-catalog-migration 评分笔记

- 整体质量高：`StartMigration` 用 `GoToMany` 同时启动 `ReadPage` 和 `WritePage`；读者每次 Execute 读一页，cursor 和累计数放在 Step input；写者 `pages.forOne()` 单消费者按顺序写，最后一页带 `last` 标志作为结束标记，写完后输出 `Report(read, written)`。compile 和 visualize 都通过。
- 没有发现严重的 Dex 规则违规。WaitFor 只等 Channel，Channel 和 Attribute 都在 `PersistenceSchema` 里，Registry 里只有一个 Flow type。
- 结束标记合在最后一页消息里（end 标志），属于 rubric 认可的替代方案；Channel 保持发布顺序，所以标记一定在所有记录之后。
- 写者用 `ForceComplete` 而不是 `GracefulComplete`。读者在发布最后一页的同一次 commit 里已经 `DeadEnd`，所以此时没有别的活跃 Step 会被放弃，结果是对的；但用 `GracefulComplete` 更能表达意图，也更稳妥。
- `records-read`/`records-written` 也在 `StartMigration` 里置零。这发生在两个分支开始之前，不会和分支并发写，不算违反"只由各自分支写"。
- Java 的 `export.fetchPage` 是阻塞调用，没有客户端超时。只靠 3 分钟 method timeout 和 heartbeat timeout 限制每次尝试；建议给真实客户端加超时（rubric 只建议，不计分）。
- rubric 没覆盖的问题：读者重试 `maximumAttempts(20)`/`totalDuration(12h)`，写者 `maximumAttempts(50)`/`24h`，用尽后 Flow 会失败，旧系统关闭日期前没有预警或补救路径；另有一个多余的 `reading-done` Attribute（无害）。
- rubric 没覆盖的优点：写者每 50 条记录 `recordHeartbeat`，并设 2 分钟 heartbeat timeout，长页写入不会被误判超时；controller 用 `requestId` + `ignoreAlreadyStarted` 让启动幂等。
- 容量（200 万条记录排在 Channel 里可能超过 `limits.maxFlowStateBytes`）按 rubric 不计分，本方案和参考答案一样没有处理。
- 没有失败项，所以不需要对应的 skill 指引。

rubric_passed/rubric_total: 9/9
