# f372e410 / C15-catalog-migration 评分笔记

- 整体质量高：`StartMigration` 用 `goToMany` 同时起读写两个分支；`ReadPages` 每次 Execute 读一页、cursor（`pageNumber`）放在 Step input 里，然后 `goTo` 自己；`WritePages` 是 Channel `pages` 唯一的消费者（`forOne`），每条消息一页，页内逐条按序写入；最后一页的 `lastPage=true` 当作 end marker，写完它才进 `ReportMigration`，再 `gracefulComplete` 输出两个计数。
- 没有严重的 Dex 规则违规。WaitFor 只有 `pages.forOne()`；persistence schema 完整；两个计数 Attribute 各由自己的分支写（`StartMigration` 只在分支启动前清零）。
- 超时：读取 Step 的 `heartbeatTimeout` 和 `executeMethodTimeout` 都是 3 分钟，高于一页一分钟。`OldCatalog.fetchPage` 是阻塞的 Java 调用，没有自己的 client timeout（推荐加，不计分）。
- rubric 没覆盖的风险：`WritePages` 的 heartbeatTimeout 是 2 分钟，但每 50 条才 `recordHeartbeat` 一次；新目录单次写入如果超过约 2.4 秒，attempt 就会因 heartbeat timeout 被取消并重试。写入幂等，所以不会丢也不会重复，但可能一直重试。改成每条都 heartbeat，或按写入延迟调整 timeout 会更稳。
- rubric 没覆盖的优点：heartbeat checkpoint 记录页内的写入位置，重试从断点继续（`hasLastHeartbeatValue`），而且在写完之后才记录，符合 java/primitives.md 里 "record it only after the work is complete" 的说法；循环里检查 `isCancellationRequested`。
- rubric 没覆盖的小问题：`ReportMigration` 读的 `records-read` Attribute 是读取分支写的。因为 publish 和计数写入在同一次提交里，读到的值是对的，但参考答案把总数放进 end marker，更清楚。`records-written` 按页更新，粒度是 500 条，可以接受。读取 Step 的 retry 有 `totalDuration` 45 分钟的上限，旧系统长时间不可用时 run 会失败，业务上值得考虑。
- 容量：每条 Channel 消息带 500 条记录，写得慢时 run 的 active state 可能超过 `limits.maxFlowStateBytes`（rubric 说明不计分）。
- 结果：9/9
