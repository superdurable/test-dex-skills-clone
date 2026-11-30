# C20 run 5a29f5a8 评分笔记

- 总体质量高：手写 `TravelConversationFlow`，分块 AttributeMap（50 条/块，归档不删）+ `history-meta`（`summarizedThrough` 显式范围），keyed `approvals` ChannelMap + `requestHash` 绑定确切请求，`ExecuteApprovedCall` 用 `<flowId>:<callId>` 引用重试并在耗尽后 `ReconcileEffect` 按引用查询，模型选择在 turn 开始时复制。typecheck 和 visualize 通过，e2e 10 个用例在最后两次运行全部通过。
- 最严重的 Dex 规则问题（item 7）：Stop 与模型 Step 提交的竞争未处理。`ModelCall` 提交 `goTo(ResolveTurn)` 后 phase 仍是 `model`，此时 Stop RPC（flow.ts:409-414）再调度一个 `ResolveTurn`；第二个 `ResolveTurn` 在 flow.ts:327 看到 idle 后 `goTo(AwaitUserMessage)` 而不是 `deadEnd`，于是出现两个并行的输入循环，之后的消息会并发开 turn 并互相覆盖 turn 状态。解决 Step 不是幂等的。
- 次要问题：`appendMessages` 在加了 `turn` 锁的 Step（AwaitUserMessage、DispatchToolCall、AwaitApproval、ResolveTurn）里调用 `model.summarize`，`DispatchToolCall` 也在锁内调用搜索服务；真实慢调用时 Stop 无法取消摘要，只会 `RpcLockConflictError`（控制器约 6 秒后放弃）。
- rubric 未覆盖的不足：审批用真值判断（flow.ts:216 `decision.approved`，main.ts:39 `!!body.approved`），HTTP 传入 `"false"` 字符串会被当作批准；参考答案只接受字面量 `true`。本次按 item 4 主要要求（call ID 绑定、hash、持久化）判通过，但这是边界缺陷。
- rubric 未覆盖的优点：`clientMessageId` 去重、`requestHash` 防止批准与展示不一致、snapshot 返回 queued 消息、archive 采用零填充 key 支持按 token 翻页。
- 可避免失败的 skill 指引：`dex-app-builder/references/core/patterns.md` "Stop a turn with canceling steps"：「A model Step can commit between the RPC's snapshot and its commit」以及「The resolution Step ... is idempotent」，Verify 清单中的 "Stop ... racing a model Step commit"；照做应让过期的 `ResolveTurn` 以 `deadEnd` 结束，并把摘要放到不持锁、可被 Stop 取消的 Step 中。

rubric_passed/rubric_total = 9/10
