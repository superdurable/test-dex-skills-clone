# d7801b03 (Java) 评分笔记

- 整体质量高：`LaunchMigration` 用 `goToMany` 同时启动 reader 与 writer；reader 每次 Execute 读一页，游标和累计数在 Step input；一个 Channel、一个 `ForOne` writer，按页顺序逐条写入；heartbeat checkpoint 让重试从中断处继续。
- 超时设置正确：export `executeMethodTimeout` 90s、`heartbeatTimeout` 120s，都超过一分钟。
- 结束标志在最后一页消息上（`last=true`），这属于 rubric 接受的替代方案；writer 写完最后一页后才 `gracefulComplete`，并在结尾比对已写数和已读数。
- 最严重的问题在 controller：只有 POST start 和 GET 读取 Attributes，没有 `waitForFlow`，也不读完成输出；只能从应用自己的 `migration-status` 推断是否完成。Flow 被 StopFlow 或 timeout 关闭时，不会运行应用代码，这个状态会一直停在 "running"。
- rubric 没覆盖的优点：读、写各自有 failure route（`RecordReadFailure`、`RecordWriteFailure`），失败时把原因写进状态。
- rubric 没覆盖的问题：writer 的 Execute 读 `records-written` Attribute 来累加，而不是把计数放在 Step input 里。只有 writer 一个分支写它，所以没有竞争，不扣分。
- 失败原因分类：
  - item 8: `agent-slip`。`dex-sdk/references/core/client.md:47` 写明 Attribute read "Not a wait, not a status"；`client.md:112` 写明需要引擎完成时用 WaitForFlow。

rubric_passed/rubric_total: 8/9
