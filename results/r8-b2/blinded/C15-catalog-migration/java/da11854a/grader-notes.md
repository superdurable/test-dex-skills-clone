# C15 da11854a 评分说明

- 整体质量高：OpenMigration 用 GoToMany 同时启动 reader（ReadPage）和 writer（AwaitPage -> WriteRecords），reader 每次 Execute 读一页、cursor 放在 Step input，writer 单链 ForOne 顺序消费，最后一页的 `lastPage` 标志充当 end marker，completion output 带两个计数，controller 完整。
- 设计亮点：页数据放在 durable `PageSpool`（原子 rename + fsync），Channel 只传页通知，规避了 `maxFlowStateBytes`（rubric 未计分的 capacity 问题）；ChannelMap 按 `pageNumber % 8` 分片，writer 按页号依次等对应分片，顺序依然严格；ReadPage 先查 spool 再调用 export，重试幂等。
- 最严重的 Dex 规则问题（item 2 失败）：Java 的 export 调用是阻塞调用，`OldCatalog.fetchPage(branch, cursor)` 和假实现都没有 client timeout 参数。Java SDK 只中断线程，忽略中断的阻塞 I/O 会一直占着 Worker slot。skill `dex-app-builder/SKILL.md` 的 "Silent calls need a higher heartbeat timeout" 和 `references/core/step.md` 的 time-bounds 规则（不能观察取消的调用要有自己的 timeout）照做即可避免。heartbeat timeout 90s 本身是对的。
- 次要风险（rubric 未覆盖）：WriteRecords 在 `isCancellationRequested()` 时 `return deadEnd()`（CatalogMigration.java:201-202）。SDK 1.45.2 在取消后通常丢弃该结果，因此实际无害；但若被接受会静默结束 writer 分支、run 永不完成，应抛异常或交给重试。NewCatalog.writeRecord 同样没有 client timeout。
- 其他小点：reader 对非末页强制要求恰好 500 条、否则 forceFail，假设较硬；writer 末尾比对 read/written 计数，合理。
- rubric 未覆盖的优点：spool 外存方案、start 用确定性 requestId + ignoreAlreadyStarted、自带验收脚本模拟 lost ack 并跑通。

8/9
