# C15 run 8824803b 评分笔记

- 整体：结构清晰，`BeginCatalogMigration` 用 `goToMany` 同时启动 reader（`ReadExportPage`）和 writer（`AwaitExportPage` -> `WriteCatalogRecord` -> `ReleaseExportPage`），每页一次 Execute、cursor 放在 Step input、heartbeat 75s、传 `cancellationSignal`，单 writer 用 `forOne` 按序消费，按 record number 写入，最后一页带 `last` 标志充当 end marker，完成输出含两个计数。compile 和 visualize 都通过。
- 最严重的 Dex 规则问题：页内容放在 Worker 本机磁盘 `DiskPageSpool`（`src/page-spool.ts`），Channel 只传页引用。Dex 的 Step 可能被任何 Worker 执行（sticky routing 不保证同一进程），skill 明确要求 "Keep durable state in Dex"。多 Worker 或换机重启时 `WriteCatalogRecord` 找不到页，重试 5 次后 run 失败，已读记录无法写入。rubric 的"引用外部存储"替代方案要求 durable store outside the run，本机磁盘不满足，因此第 1 项判 fail。
- 其他小问题：`ReleaseExportPage` 读取 reader 写的 `records-read` Attribute 做对账（只读、同一命令已提交，不算违规）；`ChannelMap` 按 pageIndex/500 分区以规避每 Channel 上限，设计可行但增加复杂度；`controller.wait` 只长轮询 30 秒，超时打印 running，可以接受。
- rubric 漏掉的：没有专门检查跨 Worker 的数据存放位置（只在替代方案里一句带过）；也没奖励作者对容量问题（64 MiB 状态预算）的主动考虑，本解答考虑了但选错了存储位置（应使用共享对象存储，或直接每条记录一条消息并提高限额）。
- 可避免失败的 skill 指引：`dex-app-builder/references/core/application.md` Dispatch 节 "Keep durable state in Dex; sticky routing does not promise the same process"；`core/data-handling.md` 关于外部存储需明确边界、Attributes 只存 durable references 的规则。

8/9
