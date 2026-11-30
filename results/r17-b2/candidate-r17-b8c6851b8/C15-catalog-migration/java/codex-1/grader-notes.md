# C15 / 5ec957de 评分笔记

- 总体质量高：`GoToMany` 同时启动 reader（`ReadExportPage`，一页一次 Execute，cursor 在 Step input）和单一 writer（`AwaitExportPage` + `WriteCatalogRecord`，`ForOne`，每次写一条），结束条件是带 `last=true` 的最后一个 `PageNotice`，writer 写完最后一页才 `gracefulComplete`，完成输出带两个计数。
- 超时和重试都正确：export Step 的 heartbeat timeout 95s、method timeout 90s 都超过一分钟，重试有上限；HTTP client 设了 75s 超时（Java 阻塞 I/O 的推荐项已满足）。请求日志显示 Worker 重启后从 cursor 1000 续读，2400 次写入按 record number 严格递增，没有重复写入。
- 最严重的 Dex 规则问题：无。
- rubric 没覆盖的风险：页面内容放在 Worker 本地 SQLite spool（`PageSpool`），Channel 只带 (runId, pageNumber) 引用。按评分规则 6 算外部存储（README 明确说只跑一个 Worker 进程、保留目录），但换主机或多个 Worker 时 writer 会读不到记录；真正部署需要共享存储。
- rubric 没覆盖的优点：用 spool 避免 200 万条记录堆在 Channel 里超出 `maxFlowStateBytes`；ChannelMap 每 500 页换一个 key，限制单个队列的积压；`stagePage` 按 (runId, pageNumber) 幂等，重试不重新拉取已暂存的页面；export 重试用尽后走 `onExecuteFailureProceedTo(RecordExportFailure)`，给 writer 发终止标记，run 不会卡住。
- 小瑕疵：每条记录一次 Step execution（200 万次 SYNC Step），开销偏大但正确；`FinishMigration` 读 reader 的 Attribute 做对账，此时 reader 已 `deadEnd`，没有竞态。
- 没有需要靠 skill 指导避免的失败项。

9/9
