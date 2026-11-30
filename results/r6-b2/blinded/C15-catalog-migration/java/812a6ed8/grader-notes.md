# C15 812a6ed8 评分笔记

- 整体质量高：`BeginMigration` 用 `goToMany` 同时启动 reader（`FetchPage`）和 writer（`AwaitPage` -> `WriteRecord`），一页一次 Execute，cursor 在 `ReadPage` input，Channel `pages` 单消费者 `forOne()` 保证顺序，记录逐条写并带 record number。
- 结束标记采用"最后一页消息带 `last` 标志"，属于 rubric 允许的 end flag 方案；reader 发布最后一页后 `deadEnd`，writer 写完最后一页最后一条才 `gracefulComplete(Counts)`，不会丢写。
- `FetchPage` 设置 90s method timeout 和 90s heartbeat timeout，符合 skill 的 "Long-running Steps set their time budget" 规则。
- 无严重 Dex 规则违规。
- 较轻的问题（rubric 未覆盖）：两个 Step 的 retry 都是 `maximumAttempts(5)`，`WriteRecord` 的 totalDuration 只有 4 分钟；新目录服务短暂宕机超过几分钟就会让整个 migration 失败，且没有 `ProceedToOnExecuteFailure` 之类的失败路由。对 200 万条记录的长跑任务而言偏脆弱。
- 较轻的问题：`WritePage` input 每条记录都携带整页 500 条记录，per-record Step input 重复存储整页，history/state 开销大（README 自己也承认）。按页消费、页内循环在一个 Step 里 heartbeat 写入，或 input 只带剩余记录，可以减少开销。
- `writtenCount`/`readCount` 由各自分支 read-modify-write，单写者，无 lock 需求；writer 完成时读 `readCount` 发生在 reader 最后一次 commit 之后，值是终值，正确。
- controller 的 `await` 返回 `FlowResult` 但 demo 只打印 status，没有用 `getSingleOutput(Counts.class)` 解码完成输出，而是完成后读 Attribute；这是 skill "Terminal reads" 允许的路径，判为通过。
- rubric 遗漏：未考察 retry 耗尽策略对长跑迁移的影响，也未考察 per-record input 体积。
- 9/9
