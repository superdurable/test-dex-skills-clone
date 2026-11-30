# 06e495ff 评分说明（TypeScript）

- 整体质量好：goToMany 启动 reader 与单一 writer，reader 的 method timeout 和 heartbeat timeout 都是 3 分钟且传入 cancellationSignal，每页一条 Channel 消息，writer forOne 逐条写并用 heartbeat 检查点续写，最后一页 last 标记作结束标记，完成时核对 read==written 并输出报告。
- 最严重的问题：业务说新目录“以 record number 作为 reference”，但 ExportRecord 只有 title（services.ts:2），写入时用 Flow 自己拼的 `m{migrationNumber}-r{seq}`（migration-flow.ts:53,103）。同一次运行内重试仍然幂等，但真实目录用 record number 去重和关联“后面的记录引用前面的记录”，合成 reference 和它对不上；换一个迁移号重跑会重复写入。
- rubric 没覆盖的：容量（Channel 积压）不评分。
- 第 9 项的“type names”按 Flow 和 Step type 判定。
- 失败原因分类：
  - 第 4 项 `agent-slip`：`dex-sdk/references/core/channel.md:31` 要求消息处理幂等，“keyed by a business ID in the message”；agent 丢掉了业务 ID（record number），改用位置序号。
- 若按 channel.md:31 用消息里的业务 ID（record number）作写入 reference，即可避免。

8/9
