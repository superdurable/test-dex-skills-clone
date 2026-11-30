# 945b1d1f / C15-catalog-migration 评分说明

- 总体：结构清楚。`BeginMigration` 用 `goToMany` 同时启动读写两个分支。reader 每次 Execute 读一页，cursor 放在 Step input 里。writer 用 `ChannelMap.forOne` 按页号顺序消费，一次调用写一条记录，并把 record number 作为 reference。最后一页的 `last` 标志作为结束标记。两个计数 Attribute 各由自己的分支写。controller 完整。compile 和 visualize 都通过。
- 最严重的 Dex 规则问题：Channel 消息只带页的引用，记录正文放在 Worker 本地的 SQLite spool（`src/runtime.ts:20`，`.local/pages.sqlite`）。README 明说只在同一台主机上共享。writer Step 被分到另一台主机的 Worker 时会 `forceFail`（`src/migration.ts:204-206`）。主机磁盘丢失时，已读未写的页也会丢。rubric 明确规定这种情况在第 1 项判失败。
- 次要问题：写入进度的 checkpoint 同样记在本地 spool（`acknowledgeRecord`），不在 Dex 中。`FetchExportPage` 重试时优先读本地 spool。所以正确性依赖 sticky routing 一直落到同一台主机。
- rubric 没覆盖的优点：读到的页做了校验（页大小、cursor 不前进、总数超过上限时 `forceFail`）。所有 export 和 write 调用都传了 `AbortSignal`。`FinishMigration` 再核对一次 `read === written` 才完成。
- rubric 没覆盖的问题：`WriteCatalogBatch` 一次 Execute 写 100 条，但不发 heartbeat，只靠 120s 的 heartbeat timeout。真实 catalog 变慢时，这个时限可能不够。`FetchExportPage` 设了 `maximumAttempts: 5`，export 偶发故障持续几分钟就会让整个迁移失败。
- 能避免失败的 skill 指引：`dex-app-builder/references/core/application.md:55` 写明 "Keep durable state in Dex; sticky routing does not promise the same process"。照这条做，就会把记录本身发到 Channel（参考答案的做法），或者存到所有 Worker 都能访问的持久存储。
- 8/9
