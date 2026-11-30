# a36d22f4 / C15-catalog-migration 评分说明

- 总体质量高：`BeginMigration` 用 `goToMany` 同时启动 reader 和 writer；`ReadExportPage` 每次 Execute 读一页，页号放在 `Cursor` 输入里，75s 的 execute timeout 和 heartbeat timeout 都超过一分钟；单个 `WriteExportPage` 用 `forOne` 按顺序消费 `export-pages`，每条记录都带记录号写入。
- 结束逻辑正确：reader 读到空的 end 页时发布 end marker 并 `deadEnd`，writer 消费到 marker 后才 `gracefulComplete(Result(read, written))`。两个计数 Attribute 各由自己的分支写入。
- 没有发现严重的 Dex 规则违规。编译和 `dexcli visualize` 都通过。
- 小问题一：writer 一次 Execute 写一整页（500 条），只在整页写完后才更新 `records-written`，所以进度按页更新。重试会重复写已写过的前缀，靠目标端按记录号去重保证正确，README 已说明。
- 小问题二：controller 的 `waitForFlow` 只等 5 分钟。200 万条记录的迁移会先触发 `LongPollTimeoutException`，Main 捕获后可以再次 wait。它也不解码完成输出 `Result`，而是在完成后读 Attribute 里的计数（rubric 第 6 条允许）。
- 小问题三：writer 在 marker 分支读取 reader 的 `records-read` 做一致性校验（:64）。因为 marker 在最后一次 `read.set` 提交之后才发布，快照里的值已经是最终值，所以是安全的，但这让 writer 依赖了另一个分支的 Attribute。
- rubric 没覆盖的优点：README 明确指出 Channel 积压可能超过 64 MiB 的 `limits.maxFlowStateBytes`，并写了导出页校验、`requestId` 去重和 `IdReusePolicy.DISALLOW`。
- rubric 没覆盖的缺点：writer 的 executeRetry 只允许 5 次，目标端长时间故障时整个迁移会失败，不会一直等它恢复（README 写了“exhausted retries fail the Flow”）。
- 没有失败项，所以没有需要对照的 skill 指引。

rubric_passed/rubric_total: 9/9
