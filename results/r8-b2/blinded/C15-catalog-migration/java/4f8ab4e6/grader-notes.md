# 4f8ab4e6 / C15-catalog-migration 评分笔记

- 整体质量较高：`StartMigration` 用 `goToMany` 同时启动读、写两条分支；`ReadPage` 每次 Execute 读一页、cursor 放在 Step input，把整页发布到 `pages-to-write` Channel；单一写分支 `TakePage`（`forOne`）-> `WriteRecords` 按导出顺序逐条写入，每 100 条提交一次以更新 `records-written`。
- 结束判定：最后一页带 `last=true`（rubric 允许的 end flag 写法），写分支写完最后一页才进入 `FinishMigration` 并 `forceComplete` 输出两项计数；读分支在发布最后一页的同一次提交里 `deadEnd`，不会丢写入。
- 最严重的 Dex 规则问题（item 2 失败）：旧系统导出调用 `Services.OldCatalogExport.fetchPage(branch, token)`（`Services.java:9`、`Fakes.java:17`）在 Java 中是阻塞调用，却没有自己的 client timeout，接口也没有声明会响应 interrupt；`MigrationFlow.java:94` 的 `catch (InterruptedException)` 只对可中断的 client 有效。method timeout 3m、heartbeat timeout 4m 本身设置正确。
- 遵守 `dex-app-builder/SKILL.md` 第 280 行（"Silent calls need a higher heartbeat timeout"：忽略 interrupt 的 Java 调用要有自己的超时）、`references/core/step.md` 第 157 行、`references/backend-implementation.md` 第 142-143 行，就能避免这个失败：fake 接口应保留真实 client 会接收的超时参数（如 90 秒）。
- rubric 未覆盖的点（好）：controller 用 `requestId` + `ignoreAlreadyStarted` 让重复启动挂到同一个 run；`FinishMigration` 额外校验 read == written，不一致时 `forceFail`；写入循环检查 `isCancellationRequested` 并 `recordHeartbeat`。
- rubric 未覆盖的点（中性/小问题）：写分支在 Execute 里对 `records-written` 做读改写（单写者，无竞争，但参考答案把计数放在 Step input 更稳妥）；`ReadPage` 每次读取 `branch` Attribute 而非放在 cursor 里；每页最多 500 条记录经 `WriteRecords` Step input 传递，Step input 体积偏大；`start_input_unresolved` visualize 警告来自 `MigrationRequest` 声明在 `Dtos.java`。
- 容量问题（2 百万条记录排队在 Channel 中可能超过 `limits.maxFlowStateBytes`）按 rubric 不计分。

8/9
