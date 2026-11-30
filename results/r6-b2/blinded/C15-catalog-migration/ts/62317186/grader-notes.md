# C15-catalog-migration / run 62317186 评分说明

- 总体质量高：`StartMigration` 用 `goToMany` 同时启动读、写两个分支；`ReadExportPage` 每次 Execute 只取一页，cursor 和累计读数都在 Step input 里，重试或重启从正确页继续；export 调用的 timeout 和 heartbeat timeout 都设为 150s。
- 写分支只有一个消费者（`exportedPages.forOne()`），每页一条消息，`WriteRecords` 按顺序分块（每块 100 条）写入并 `goTo` 自身，写调用带 `recordNumber` 作为 reference，重试是安全的。
- 结束标记用最后一页消息上的 `last` 标志（rubric 列出的可接受替代方案），写分支写完带标志的那页后才 `gracefulComplete`，输出包含读数和写数；另外比较 `written !== recordsReadTotal` 作为防御性检查。
- 计数 Attribute 各自只有一个写入者，controller 用 `migration-<n>` 作为 Flow ID，并用 `getAttributes` 和 `waitForFlow` 读取。compile 和 visualize 都通过，无诊断。
- 最严重的 Dex 规则问题：没有实质违规。小问题：`migration-status` 由两个分支写（读失败 Step 和写分支），违反 attribute.md 的“需要顺序时用单一写入者”建议；但两边不会在成功路径上竞争（读分支在最后一页后已 `deadEnd`），实际是良性的。
- 读写失败时 `executeRetry` 最多 5 次后 `forceFail`。旧系统有固定的关停日期，这样会让迁移过早失败；不过可以通过 `ALLOW_IF_PREVIOUS_FAILED` 重启，重复写入也是幂等的。rubric 没有考察重试策略和业务截止时间的取舍。
- rubric 没覆盖的优点：`WriteRecords` 定期 `recordHeartbeat`；读数用绝对值计算，避免重试后重复计数；写数从本分支独占的 Attribute 读出再写回，单写入者下是安全的。
- rubric 没覆盖的风险：`WriteInput` 每个分块都携带整页 500 条记录，Step input 偏大；Channel 积压的容量问题按 rubric 不计分。
- 如果遵循 attribute.md 第 109 行（单一写入者），`migration-status` 可以只由一个分支写，或者改由 Flow 结果推导。

9/9
