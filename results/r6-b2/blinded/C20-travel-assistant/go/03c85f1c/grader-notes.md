# C20 travel assistant 评分笔记（run 03c85f1c）

- 总体：手写 Go Flow `TravelConversationFlow`，质量高。长 Step（`callModel`、工具）不持锁，短 commit Step 与 Stop/审批 RPC 共享 `turn-state` 锁裁决竞争；compile 和 visualize 均通过，还附带真实 server 的集成测试。
- 历史：50 条一块的 chunked AttributeMap，`current` + 不可变归档块 + `prev` 副本，从不删除；翻页通过 Client `GetAttributes` 只读一个 instance。summary 带 `CoveredThrough` 明确范围。
- 卡片工具：`runWriteTool` 单独 Step，引用 `<FlowID>:<CallID>`，重试复用同一引用，并先用 `FindOperation` 查询；重试耗尽进入 `recoverWriteTool` 记录 unknown，不会重复扣款。
- Stop：只在 model/awaiting_approval 阶段取消无副作用的 Step；tool_running 阶段只设 `StopRequested`，写工具结果保留后再结束 turn。审批与 Stop 通过同一锁裁决，审批绑定 CallID + fingerprint。
- 最严重的 Dex 规则问题：无。
- 小问题（rubric 未覆盖）：模型输入只取 `prev`+`current` 窗口中未被 summary 覆盖的消息；若 `planCompaction` 找不到 user 消息边界（一次很长的工具循环），窗口之前、summary 之后的消息会静默丢出模型输入。Stop 后被中断的部分回答文本不保存（只有 notice）。turn 结束后 phase 回到 idle，而不是显式 `stopped` 状态（用 notice 消息记录，可接受）。
- rubric 漏掉的优点：审批有 7 天过期 Timer，`DecideApproval` 防重复决定，发送消息用 RequestID 去重，`commitModelReply` 丢弃 Stop 之后到达的回复。
- 若遵循 skill：`patterns.md#durable-ai-agents` 的 summary 范围规则如果要求 summary 覆盖到窗口起点，就能避免上面的边界情况；本次没有扣分项。

rubric_passed/rubric_total = 10/10
