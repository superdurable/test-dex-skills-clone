# 8051d293 (TypeScript) 评分说明

- 业务设计正确：StartMigration goToMany 启动 reader 和 writer；reader 每次 Execute 读一页，export 调用 75 s abort，Step timeout/heartbeat 90 s。
- writer 单一消费者 ReceivePageBatch(forOne) -> WritePageBatch，页内按顺序写，heartbeat 值做断点续写，recordNumber 作为去重引用。
- 结束标记用最后一页的 last 标志（rubric 接受的方案），writer 写完最后一页才 gracefulComplete；最后一页携带 recordsReadSoFar，writer 不读 reader 的 Attribute。
- 额外加了失败后人工重试（ReadFailed/WriteFailed + RPC），WaitFor 只写 Attribute 并等 Channel，符合 `core/step.md:26`。
- 客观检查 visualize 失败：read-state、write-state 是 indexed Attribute 却没有 `dex:indexed-attribute` directive（`dex-app-builder/references/fdg-authoring.md:113` 给了写法），属 agent-slip；而且这两个 Attribute 根本不需要索引。该项不在 rubric 内，不计分。
- fake catalog 不去重，只记录调用，rubric 允许。
- 没有 rubric 失败项，无需原因分类。

9/9
