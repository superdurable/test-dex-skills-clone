# 42dcffc6 / C15-catalog-migration 评分笔记

- 总体质量高：`BeginMigration` 用 `goToMany` 同时启动 reader 和 writer；reader 每次 Execute 取一页，cursor 放在 Step input 里，页面先写进 SQLite spool（`src/spool.ts`），再把页号发布到 `ChannelMap readyPages`；writer 按页号用 `forOne` 取，每次 Execute 写一条记录，带 `record_number`。
- 机制与参考不同但等价：Channel 消息只带页面引用（属于"外部存储引用"的可接受方案），按 `pageNumber % 8` 分到 8 个 lane。每个 lane 都是 FIFO，writer 一次只等一个页号，还核对 `readyPage === pageNumber`，所以顺序保证不变。
- 结束条件：没有单独的 sentinel，`next_cursor === null` 的最后一页就是结束标记；writer 写完它之后才进 `ReportMigration`，reader 只 `deadEnd`。保证与 sentinel 相同，判为通过。`ReportMigration` 读另一个分支的 `exportFinished` 和 `records-read` 做核对；这两个值和最后一页的发布在同一次 commit 里，所以没有 race。
- 超时：export Step 的 method 和 heartbeat timeout 都是 85s（大于 1 分钟），传了 `cancellationSignal`，客户端还有 70s 超时；write Step 20s，客户端 10s。重试用默认策略，有上限。4xx 归为 `PermanentCatalogError` 后 `forceFail`。
- services log：1200 条 applied，4 条 duplicate，没有重复 applied；有 1 次 export 被客户端中断（代理自己做的重启测试），恢复正确。
- 最严重的 Dex 规则问题：无。
- rubric 没覆盖的风险：spool 是 Worker 本地 SQLite 文件。多台 Worker 主机或者换主机时，页面不能共享（README 写明了要复用同一个 spool）。真实部署需要共享的外部存储。按 grader 规则 6，本地替身可以接受，不扣分。
- rubric 没覆盖的优点：只把页面引用放进 Dex，避开了 rubric 提到的 `limits.maxFlowStateBytes` 容量风险；reader 重试时先 `spool.find`，不会重复取同一页。
- 客观检查：job.json 里 visualize 是 `error`，原因是 workspace 没有 `node_modules`，analyzer 找不到 typescript（`typescript_analyzer_failed`），属于环境问题。我把 `--typescript-compiler` 指向本机已有的 typescript，输出到 scratchpad 重跑：`valid: true`，没有 diagnostics，所以记为 pass。compile 沿用 job.json 的 pass。
- 9/9
