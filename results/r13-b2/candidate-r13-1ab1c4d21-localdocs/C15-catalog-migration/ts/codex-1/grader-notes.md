# C15-catalog-migration / 4019fff2 评分笔记

- 整体质量较高：GoToMany 起读写两个分支；reader 每次 Step 读一页、cursor 放在 Step input 里，heartbeat 和 method timeout 都设为 90s，并传了 AbortSignal；页面暂存在 SQLite spool（外部存储，Flow 里只放页号），writer 按页号和 offset 一次写一条，顺序严格。服务日志：export 3 次，写入 1200 条 applied，没有重复。
- 最严重的 Dex 规则问题：完成判定没有用同一 Channel 上的结束标记，而是在 WaitFor 里读 `readProgress.exportComplete` 这个 Attribute，再比较计数；Channel 只发合并后的唤醒信号（`size()==0` 才 publish），自己造成的竞态靠 1s `Timer.byDuration` 轮询兜底（migration.ts:100-121）。等一页慢导出（最长 1 分钟）时 writer 每秒循环一次 AwaitExportPage，history 会膨胀。结果是对的，但正是 rubric 第 5 条明确判 fail 的模式。
- Controller 只读状态和计数，没有 waitForFlow，也不读 completion output（第 8 条 fail）。
- rubric 没覆盖到的优点：spool 的 page manifest 防止重叠的 attempt 重复插入；写完一页就回收数据；2 百万上限和 cursor 重复都有防护；4xx 归为永久错误，直接 forceFail。
- rubric 没覆盖到的风险：spool 是 Worker 本地 SQLite 文件，多个 Worker 必须共用一个磁盘（README 写了这个前提）；`AwaitExportPage.execute` 用 `spool.discardRecords` 做外部删除，算是有副作用的清理，但它是幂等的。
- visualize 有一个 warning，`start_input_unresolved`（start Step 是 voidCodec），不影响结果。
- 能避免失败的 skill 指引：dex-app-builder `references/core/patterns/channels-and-updates.md` 的 "Drain" 模式（reader 结束后 publish end marker，writer 用 `ForOne` 消费，读到 marker 才 gracefulComplete，利用 Channel 的 FIFO）可以避免第 5 条；`references/core/client.md` 的 WaitForFlow（等终态和 output）可以避免第 8 条。

7/9
