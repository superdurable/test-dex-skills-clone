# 3b4a780e / C15-catalog-migration 评分说明

- 整体质量高：`StartMigration` 用 `goToMany` 并行启动 reader 和唯一 writer；reader 每次 Execute 取一页、cursor 放在 Step input，`heartbeatTimeoutMs` 75s 大于一分钟并传 `cancellationSignal`；writer 用 `forOne()` 顺序消费，按 offset 校验顺序，end marker 由 reader 最后一次 Execute 在最后一页之后发布，writer 收到 marker 才 `gracefulComplete` 并输出两个计数。
- 最严重的 Dex 规则问题：记录内容只存在 Worker 本地磁盘的 `PageSpool`（`src/page-spool.ts`，key 含 flowId/runId/offset），Channel 只传页引用。skills `core/application.md` Dispatch 节要求 "Keep durable state in Dex; sticky routing does not promise the same process"。多 Worker 部署或磁盘丢失时，writer 找不到已暂存页面会抛错，重试耗尽后 run 失败；旧系统关停后这些已读页面无法重读。README 写明了"replacement Worker needs access to the same directory"，所以按 rubric 的"页面存在 run 之外的持久存储"这一可接受替代方案判 pass，但它比 S3 这类共享对象存储弱。
- rubric 没覆盖的优点：用 spool 主动处理了 `maxFlowStateBytes` 容量问题（rubric 不计分）；writer 每 25 条提交一次并用 heartbeat value 作为重试 checkpoint，单次写调用有 60s `AbortSignal.timeout`；controller 用 `requestId` + `IdReusePolicy.DISALLOW` 处理重复启动。
- rubric 没覆盖的小问题：`StartMigration` 也写 `recordsRead`/`recordsWritten`（仅在分叉前初始化，无竞争）；`TakeExportPage` 读 reader 分支写的 `recordsRead` 做校验，值与 end marker 同一 commit，结果一致但属于跨分支读；`wait` 只等 30s，长迁移需要重复调用。
- 若遵循 skills `core/application.md` 的 "Keep durable state in Dex" 和 `core/data-handling.md` 关于 sticky routing 只是性能提示的说明，会把页面放进共享持久存储或 Channel，而不是 Worker 本地目录。
- 9/9
