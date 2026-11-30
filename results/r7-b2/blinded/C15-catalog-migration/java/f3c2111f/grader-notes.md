# C15-catalog-migration / f3c2111f 评分笔记

- 总体质量高：`StartMigration` 用 `goToMany` 同时启动读分支和写分支；`ReadExportPage` 每次 Execute 读一页，游标放在 Step input，超时 2 分钟、heartbeat 超时 3 分钟；写分支单链 `AwaitExportPage`(`forOne`) -> `WritePage`，严格按导出顺序写入，并以 record number 作为引用。
- 结束判定用最后一页的 `last` 标志（同一 Channel 上带结束标志的消息，属于 rubric 认可的替代方案）；读分支 `deadEnd`，写分支写完最后一页才 `gracefulComplete`，输出 `Report(recordsRead, recordsWritten)`。
- 计数 Attribute 各由单一分支写入，Controller 用 `client.getAttributes` 读取，Flow ID 为 `migration-<number>`，`waitForFlow` 取结果。
- 最严重的 Dex 规则问题：无实质违规。小问题：`WritePage` 在完成时读取读分支写的 `records-read` Attribute（因最后一页的 publish 与计数在同一次提交、早于写分支消费，所以值是终值，安全，但参考答案让结束消息携带总数，耦合更小）。
- `records-written` 按页（500 条）更新，进度粒度较粗；`WritePage` 用 heartbeat 值记录页内进度，重试从断点续写，设计合理。
- 读写失败分别进入 `ReadFailed`/`WriteFailed` 并 `forceFail`，同时写入 `migration-status`/`failure-detail`，失败可见，没有静默跳过记录。
- rubric 未覆盖：`visualize` 有 2 个 `start_input_unresolved` warning（Start input 类型定义在 `Migration.java` 而非 Flow 源文件），影响 Dex Web 生成启动表单；基线 skills 未提到这一点，把 Start input 类型与 Flow 放在同一源文件即可避免。
- rubric 未覆盖（正面）：start 使用稳定 `requestId` + `IdReusePolicy.DISALLOW` + `ignoreAlreadyStarted`，同号不同分馆返回 409，幂等性处理到位。
- 容量问题（单 run 状态上限）按 rubric 不计分。
- 9/9
