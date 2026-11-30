# f490a45e / C20-travel-assistant 评分备注

- 总体质量高：基于已发布的 `@superdurable/dex-agents` 0.6.17 builtin loop，正确打开 compaction 并设 `retainedMessageLimit: null`，分页按 `agentMessageIndex` + 单个 chunk 实例读取，`cancelTurn`、`updateSessionSettings`、`resolveInterrupt`、event Stream resume 都接上了，typecheck 通过。
- 最严重的问题：reload 的读取（`controller.ts:86-102` 的 `state` 和 `history`）不返回排队中的用户消息；`agentState` 不含队列，应用没有调用 `getAgentSnapshot`（其 `queuedMessages` 字段）。刷新后员工看不到自己已发出但还没被处理的消息。按 rubric 第 8 项判 fail。
- 卡片工具用了 `effect: "idempotent_write"` + `requiresApproval: true`，走 `CallTool`（有重试），不是 `CallSingleAttemptTool`。由于每次重试复用 `flowId/turnId/toolCallId` 的 idempotencyKey，且 provider 先按 reference 查询再提交、credit 有 UNIQUE 约束，保证等价，第 5、7 项按等价机制判 pass。但安全性完全依赖外部服务按 reference 去重；用 `non_idempotent_write` 会更稳妥，rubric 对此没有区分。
- rubric 未覆盖的优点：fake provider 用 SQLite 模拟“已扣款但超时”并在重试时对账；cancel 校验 booking 归属本员工；Stop 后 controller 隐藏已取消的 approval；`dex-dev.yaml` 调高 `maxFlowStateBytes` 以容纳长对话。
- rubric 未覆盖的不足：`state()` 在 stopping 时把 approvals 置空，属于展示层推断；`history()` 第二次读 index 的补读逻辑只重试一次。
- 可避免失败的 skill 指引：`dex-app-builder/references/core/patterns.md` 的 Durable AI agents 一节要求“一个只读 snapshot RPC 同时返回 history、queued 和 steered messages”；直接调用 dex-agents 的 `getAgentSnapshot`（含 `queuedMessages`）即可满足。

rubric_passed/rubric_total: 9/10
