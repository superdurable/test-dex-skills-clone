# C15 catalog migration / a18878f8 评分笔记

- 总体质量高：`StartMigration` 用 `goToMany` 同时启动 `ReadPage`（每次一页、cursor 放在 Step input 里自循环）和 `WritePage`（`pages.forOne()` 单写者链），页消息带 `last` 标志作为结束标记，写者消费到最后一页才进 `FinishMigration` 并 `forceComplete` 输出两个计数。编译与 `dexcli visualize` 均通过（仅 2 个 `start_input_unresolved` warning，因 DTO 在 `Dtos.java`）。
- 没有发现严重的 Dex 规则违反。WaitFor 只等 Channel；Channel 与三个 Attribute 都声明在 `PersistenceSchema`；计数 Attribute 分别只由读者、写者在各自 Execute 中与 publish/写入一起原子提交。
- 时间上限：`ReadPage` 的 method timeout 与 heartbeat timeout 都设为 3 分钟，高于"一页最多一分钟"；`WritePage` 每 50 条记录 heartbeat 一次，heartbeat timeout 2 分钟。
- 需要记录的缺口：`OldCatalogExport.fetchPage` 是 Java 阻塞调用，不响应中断，也没有自己的 client timeout；rubric 规定这一项推荐但不计分。SKILL.md "Silent calls need a higher heartbeat timeout" 那条建议给这类调用设自己的 timeout。
- `WritePage` 收到取消时返回 `deadEnd()`（`MigrationFlow.java:135`）。按 step.md，Dex 会丢弃被取消 Step 之后的结果，所以无害；但抛异常会更清楚。
- `FinishMigration` 在 read != written 时 `forceFail`，这是额外的一致性兜底，不是用 Timer 轮询计数，不触发第 5 项的失败条件。
- 读写都配了较大的重试预算，耗尽后经 `ReadFailed` / `WriteFailed` 设置状态并 `forceFail`，失败路径明确。
- rubric 未覆盖的点：控制器用 `requestId`（sha256(number+branch)）加 `ignoreAlreadyStarted` 做幂等启动，做得好；没有给读者预读设上限（README 写明是有意为之），Flow 状态体积问题按 rubric 不计分。
- 所有 rubric 项均通过，没有失败项需要追溯到某条 skill 指引。

rubric_passed/rubric_total: 9/9
