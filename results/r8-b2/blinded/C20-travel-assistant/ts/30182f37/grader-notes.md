# C20 30182f37 评分笔记

- 总体：基于 `@superdurable/dex-agents` 0.6.17 的 TypeScript 方案，配置正确，typecheck 通过；visualize 因无本地 Flow 文件跳过（本 case 不计分）。
- 关键配置都打开了：`retainedMessageLimit: null` + compaction（全历史保留、模型只看 summary + 近期）；book/cancel `requiresApproval: true`；search/policy 为 `read`；Stop 用 `cancelTurn(turnId)`。
- 分页读取按 README 做法：先读 `AgentMessageIndex`，只加载重叠的 chunk 和 window 实例，避免 `listAgentMessages`/`getAgentSnapshot` 加载全部 chunk（仅在罕见竞争时回退）。
- 卡片工具用 `idempotent_write`（`CallTool`，最多 3 次，key 固定为 `<flowId>/<turnId>/<toolCallId>`）而非 `non_idempotent_write` 单次尝试。rubric 允许"重试复用同一 reference"，且 `CallTool` 不是 background task，`cancel_turn` 后会跑完并保留结果，因此 item 5、7 判通过。
- 最严重的 Dex 规则问题：无硬性违规。风险点是 at-least-once 依赖 booking service 按 reference 去重（fake service 用 lookup + `ON CONFLICT` 模拟）；若真实服务只"接受" reference 但不去重，重试会重复扣款，`non_idempotent_write` 单次尝试更稳妥。
- rubric 漏掉的点（不利）：controller 的重载视图 `readState` + `readHistory` 不含排队消息（未使用 `getAgentSnapshot` 的 `queuedMessages`），item 8 按库自带 snapshot 判通过。
- rubric 漏掉的点（有利）：Stop 需带 turnId，防止迟到的 Stop 误停下一个排队 turn；send 按 messageId 生成 requestId 保证幂等；有端到端验证脚本 `scripts/verify.mjs` 覆盖审批、Stop、模型切换和 tool 结果保留。
- 对应 skill 指引：dex-agents README "Effects" 表建议对外部扣款这类非幂等写用 `non_idempotent_write`（默认需审批、单次尝试、`outcome_unknown`），按此可消除去重依赖。

10/10
