# C20 travel assistant / 1b31e91e 评分说明

- 整体质量高：手写 TypeScript Flow `TravelConversation`，用 `active-turn` Attribute 加一把共享锁串行化 Stop、模型结果、审批和工具结果；`BeginTurn` 用 `inbox` Channel 实现 FIFO；财务调用单独一个 Step，reference 固定在已提交的审批里。
- 服务调用正确：services-log 显示 `timeout_after_apply` 504 之后，用同一个 reference 重试得到 `duplicate`，没有重复扣款；`applied_more_than_once` 为空。
- 审批用 RPC 校验 `requestId` 后在同一次提交里调度 `RunFinancialTool`，没有用 ChannelMap，但同样绑定单个请求、持久且不会被另一个审批放行，按等价机制判 pass。
- 完整历史放在 SQLite 外部存储，Flow 只保存 `archivedThrough` 水位、summary 和最近 8 轮；按评分规则 6 视为外部存储，可接受。
- 最严重的问题（item 2 fail）：`Memory`（`types.ts:55-59`）没有记录 summary 覆盖的范围。`archivedThrough` 是归档水位，`recent` 是去掉 sequence 和 approval 的 chat 消息，从 Dex state 推不出 summary 到哪条为止。
- 摘要失败时，`ArchiveTurn`（`conversation.ts:319-324`）照样把 `older` 移出 `recent`，只留 1200 字符的片段，也没有记录哪些轮次没被真正摘要。
- 对应的 skill 指引：`dex-app-builder/references/core/patterns/ai-agents.md:18` 要求在小 Attribute 里保存 "summarized range"。照做（例如加 `summarizedThroughSequence`）就能避免这一项失败。
- SQLite 存在本机磁盘上，只适合单个 Worker 实例，README 已写明这个假设；rubric 没有考察多 Worker 部署。
- Stop 发生在审批已提交、但请求还没发出时，`RunFinancialTool` 仍会执行；rubric 说明这种情况不评分。
- rubric 漏掉的好做法：RPC 用 Idempotency-Key 作 requestId 去重；归档写入幂等，并校验冲突；读取方只看到水位以内的归档行。

9/10
