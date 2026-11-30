# C20 travel assistant 评分笔记（83caa10b）

- 总体：手写 Go Flow，编译与 visualize 均通过（1 个 lock_requirement_not_declared 警告，不计分）。审批按 Reference 绑定、卡操作单次 reference 复用加 Reconcile 记 unknown、Stop 用共享锁和 Phase 检查且不取消已开始的卡操作，这些都做得扎实。
- 最严重的 Dex 规则问题：完整 transcript 写进 Worker 本地 SQLite（travel/store.go，ArchiveTurn），Dex 只保留当前轮次和水位线。违反 skill "Dex is the default store"，本例用分块 AttributeMap 即可；本地文件在多 Worker/多主机部署下不共享，分页历史会失效。第 2 项因此判 fail。
- 第 8 项 fail：重载快照只读 conversation Attribute，看不到 inbox 里尚未处理的排队消息；没有用 PendingMessages 的只读快照 RPC。
- rubric 未覆盖的优点：RPC 使用 RequestID 去重、Lock conflict 重试；StepDurabilitySync；Stop 在已提交但未消费的审批决定上走 drain 路径，避免遗留 Channel 消息。
- rubric 未覆盖的不足：模型调用 Step（GenerateAnswer）没有提高 HeartbeatTimeout 的说明，但 15s 对假模型够用；摘要靠截断到 2KiB 丢弃最旧内容，SummaryThrough 仍表示 1..N 的范围，但最旧部分实际已不在摘要文本中。
- 可避免失败的 skill 指引：第 2 项对应 dex-app-builder/SKILL.md "Dex is the default store" 与 references/backend-implementation.md "Do not add an external database ... First evaluate partitioning, chunking"，以及 patterns.md#sequentially-chunked-attributemap；第 8 项对应 references/core/patterns.md "Expose one read-only snapshot RPC ... loads ... both pending Channels and returns history ... queued ... messages together"。

rubric_passed/rubric_total: 8/10
