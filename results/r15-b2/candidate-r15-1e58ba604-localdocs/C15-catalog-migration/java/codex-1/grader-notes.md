# f7117460 / C15-catalog-migration 评分笔记

- 整体质量高：`GoToMany` 同时启动 reader 和 writer。reader 每次 Execute 读一页，cursor 和 pageIndex 放在 Step input 里。页数据写进文件 spool（`PageSpool`），Channel 里只放 `PageTicket` 引用。`ChannelMap` 每 500 页换一个 key，避免单个 Channel 队列过长。writer 用 `ForOne` 按顺序取页，每次 Execute 串行写 20 条，并在 Step input 里记下写到哪里。
- 超时和重试都合格：export Step 的 method timeout 和 heartbeat timeout 都是 90s（大于 1 分钟），HTTP client 设了 75s timeout，重试最多 8 次（`CatalogMigration.java:219-231`）。重试时会复用已经保存的页，不会重新拉取。
- 结束标记是最后一页 ticket 上的 `last=true`，writer 写完这一页才 `gracefulComplete`，属于 rubric 列出的可接受替代方案。完成时还做了一次计数一致性校验（不一致就 `forceFail`），不是靠 Timer 轮询。
- services-log：export 调了 3 次，write 调了 1200 次，全部 applied，没有重复写，也没有多个引用。
- 最值得注意的 Dex 问题（rubric 不扣分）：spool 是 Worker 本机的文件系统（`DEX_RUNTIME_DIR/spool`）。换到另一台主机的 Worker 读不到页，writer 会重试到失败。README 要求所有 Worker 共用同一个持久目录，按评分规则 6 算作外部存储，但这不是真正共享的外部存储（比如对象存储）。spool 文件也没有自动清理。
- rubric 没覆盖的优点：这个设计主动避开了 rubric 提到的容量问题（`maxFlowStateBytes` 64 MiB），符合 SKILL.md Default limits 里"放不下的数据留在外部存储，Flow 只存引用"的建议，比参考答案更适合 200 万条记录的规模。
- rubric 没覆盖的小问题：两个计数在 Execute 里从 Attribute 读出再累加，参考答案是放在 Step input 里。因为每个计数只有一个 branch 写，结果是正确的。另外 start 的 requestId 只由 branchId 推导，同一个 migration number 换 branch 时靠 `FlowAlreadyStartedException` 拒绝。
- 可以避免上面问题的 skill 指引：`references/core/data-handling.md` 要求明确外部存储的边界。按这条做，应该选所有 Worker 共享的存储，而不是 Worker 本机的磁盘。
- 9/9
