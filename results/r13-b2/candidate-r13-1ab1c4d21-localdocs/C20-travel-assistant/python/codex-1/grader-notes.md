# 972db398 / C20-travel-assistant 评分笔记

- 总体质量高：手写 Flow，单条 turn 链（WaitForMessage -> CallModel -> RecordModelReply -> 工具/审批 -> ArchiveTurn -> AdvanceHistory），长调用 Step 不持锁，提交 Step 持 `ACTIVE` 锁，Stop 与提交 Step 互斥，结构与 skill 的 Stop 模式一致。
- 卡操作：审批绑定 `request_id`，`AdmitCardOperation` 在锁下标记 in flight，`ApplyCardOperation` 不被 Stop 取消；reference `travel-<uuid5(run_id/turn/n)>` 跨会话唯一、各次重试相同；服务日志显示 timeout_after_apply 后用同一 reference 得到 duplicate，无重复扣款。
- 历史放在 SQLite（rule 6 接受的外部存储），Dex 只保留 archived-turns 水位和 run_id；分页用 keyset，单页有上限。
- 最严重的 Dex 规则问题：无硬性违规。较弱处是摘要没有显式记录 summarized range（skill ai-agents.md 要求在小 Attribute 里保存 summarized range），靠 `Memory(summary, recent)` 原子替换隐含范围；按“同等保证”判通过。
- 其他风险（rubric 未覆盖）：`ApplyCardOperation` 失败后 `WaitToReconcile` 无限循环，服务长期不可用时 turn 永不结束、后续消息一直排队，也从不记录 outcome unknown；skill 建议重试耗尽后用 attempt progress 或显式未知结果。
- 其他风险：SQLite 是单机 Worker 本地文件，README 已说明仅限单主机部署；队列同时存在 `QUEUE` Attribute 和 Channel 两份，依赖同一 RPC 写入保持一致（WaitForMessage 里用 assert 校验）。
- visualize 两条 `lock_requirement_not_declared` 警告（不计分），实际写入都在同一把锁下。
- rubric 漏掉的好处：Stream delta 带 turn/generation/attempt/offset，UI 可识别重试后的草稿；send 用 message_id 作为 RPC request_id 去重。
- 若遵循 skill「Tools」中“重试耗尽后给出显式失败或 unknown 结果”和「Keep the conversation in Dex」中“记录 summarized range”，上述两处弱点可避免。

10/10
