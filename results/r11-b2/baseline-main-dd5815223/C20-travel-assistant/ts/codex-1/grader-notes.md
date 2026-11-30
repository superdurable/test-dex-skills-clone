# C20 run 8c479672 评分笔记

- 总体：基于 `@superdurable/dex-agents` 0.6.17 的解答，配置精准，`tsc` 通过。`retainedMessageLimit: null` 加压缩，分页按 `AgentMessageIndex` 只读相关 chunk，避开了 `list_agent_messages` 全量加载；模型切换走 `updateSessionSettings`（库按 turn 快照）；Stop 走 `cancelTurn`，卡类工具不用 task 模式。
- 最严重的问题：reload 读取（`controller.ts` `state()`）不返回排队消息。`QueuedUserMessages` 是 Channel，只能通过 `getAgentSnapshot` 读，而 controller 没用它，所以刷新后看不到已发送但尚未处理的消息。第 8 项因此判失败；Stream 本身是对的。
- 第 5 项采用 `idempotent_write`（`CallTool` 最多 3 次，每次复用同一 `idempotencyKey`），不是 rubric 举例的单次尝试。参考号 = `sha256(<flowId>/<turnId>/<toolCallId>)`，跨会话唯一，供应方按参考号去重，符合“重试复用同一参考号”，判通过。
- rubric 没覆盖的优点：fake provider 用 SQLite 账本模拟“扣款后超时”并按参考号对账；取消按预订只记一次贷记；send 用稳定 `requestId` 防重。
- rubric 没覆盖的风险：tool call ID 由模型 fixture 生成为 `<flowId>-<turnId>-<toolName>`，同一 turn 内两次同名调用会冲突（fixture 不会触发）；`contextWindowTokens: 4096` 很小，会频繁压缩。
- 能避免失败的 skill 指引：`dex-app-builder/references/core/patterns.md` 第 1128 行，“一个只读 snapshot RPC 同时返回 history、queued 和 steered messages”；用库的 `getAgentSnapshot`，或另读排队消息即可。

9/10
