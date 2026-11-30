# C20 travel assistant 评分笔记（run 332674e8）

- 总体：基于 `@superdurable/dex-agents@0.6.17` + `@superdurable/dex@1.45.8` 的高质量实现，typecheck 通过；visualize 因无本地 Flow 文件跳过（本 case 不计分）。
- 关键开关都正确打开：`compaction` + `retainedMessageLimit: null`（`process.ts:124-127`），避免了默认保留 1,000 条删除旧消息的陷阱；分页读取按 README 的 index + chunk 方式只读相关 chunk（`controller.ts:113-153`）。
- 写工具用 `idempotent_write` + `requiresApproval: true` 而非 rubric 设想的 `non_idempotent_write` 单次尝试；CallTool 最多 3 次但每次同一 `idempotencyKey`，服务端按调用方引用幂等并在超时后回查收据，满足"不重复扣款"，按替代机制判通过。
- Stop 用 `cancelTurn`，卡片工具不走 tool task 模式，已开始的写跑完并保留结果；demo 也验证了这一点。
- 最严重的 Dex 规则问题：无。
- 小缺口（rubric 未扣分）：`readState()` 不返回排队消息，重新加载后的视图看不到还在等待的已发送消息；库的 `getAgentSnapshot` 有 `queued_messages`，controller 可直接调用。
- 小风险：`idempotent_write` 的重试依赖外部服务真正按引用去重；若外部服务只"接受"引用但不去重，`non_idempotent_write` 单次尝试 + `outcome_unknown` 更稳妥（skill 中 effect 分类指引）。
- rubric 未覆盖的优点：消息长度上限与 `maxFlowStateBytes` 预算（`dex-dev.yaml`）、send 的 requestId 去重、RpcLockConflictError 有界重试、取消按 booking 唯一入账。
- rubric_passed/rubric_total: 10/10
