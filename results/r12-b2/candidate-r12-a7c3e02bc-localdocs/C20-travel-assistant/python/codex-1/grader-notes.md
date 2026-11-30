# C20 travel assistant / a80a49bd 评分备注

- 整体质量较高：手写 Python Flow，turn 状态机清晰，Stop 与审批在 ACTIVE 锁下竞争，card 操作在无锁的独立 Step 中以 `flow_id`+turn 派生的稳定参考号执行，超时后按参考号查询恢复，Stream 输出草稿、完成文本先提交到 Dex 状态再归档。compile 与 visualize 均通过（visualize 有一条 `lock_requirement_not_declared` warning）。
- 最严重的 Dex 规则问题（item 2）：compaction 不符合 durable AI agent 规则。`Memory` 的 summary 不记录覆盖的消息区间，`remember` 只是丢掉最旧行的截断摘录；审批前的 assistant 文本被 `RecordOperation` 清空，search/policy 的 tool call 与结果从不持久化，完整历史并非每条消息都可读。
- 设计取舍：完整历史放在外部 SQLite（`transcript.sqlite3`）中，由 `SaveTurn` 以 (flow_id, number) 幂等写入，`COMPLETED` 作为可见水位。skills 允许在长寿命 Flow 中把归档放到 Flow 之外，但这里所有完成的 turn 都直接外置，没有先放在 Dex 分块 AttributeMap 中，与 "Dex is the default store" 有张力，也需要单独备份；`history` RPC 在 RPC 中读外部数据库。rubric 没有直接对此扣分。
- rubric 未覆盖的优点：stop 按 turn number 防止迟到的点击停掉下一个 answer；decide 比较整份 approval preview；send 用调用方 message id 作 request_id 支持重试。
- rubric 未覆盖的不足：模型每个 turn 最多一次工具调用；审批等待用 `dead_end` 加 RPC StepMovement 恢复，可行但没有可见的等待 Step；`select_model` 不必要地占用 ACTIVE 锁。
- 可以避免失败的 skill 指引：`dex-app-builder/references/core/patterns.md` 中 Durable AI agents 一节（持久化 provider-neutral 的 user/assistant/tool-call/tool-result 消息；在小 Attribute 中记录 summarized range；"Commit a summary that covers an explicit sequence range"）以及 Sequentially chunked AttributeMap 一节。
- 9/10
