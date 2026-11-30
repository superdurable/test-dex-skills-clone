# 96a5d8d3 / C5-supplier-confirmation 评分说明

- 整体质量高：一个等待 Step 用 `AnyOf(confirmations, declines, buyerCancellations, Timer 48h)` 竞争，Execute 先查 `hasTimerFired`，确认 Channel 声明在拒绝之前，买方取消是同一 `AnyOf` 的第四个成员；fulfilment 在确认分支的 Step Execute 里，用 `flowId` 派生 idempotency key；结果既是 completion output 也是 `po-outcome` Attribute。compile 和 visualize 都通过。
- 没有严重的 Dex 规则违反。设计照搬 skill 的 Decision with Deadline：窗口 Attribute 加锁，Timer 赢时如果 Channel 里已有被接受的回答，就进 `ResolveAnswerQueuedAtDeadline`。rubric 第 2、3 条字面上要求"Timer 赢就直接取消、之后的 Step 不读 Channel"，按评分规则 5（取 skill 审核者的读法）判为通过。
- 偏离 skill 的地方（不计分）：skill 的 RPC 在发布后自己 `set(true)` 关窗口，让第一个回答决定结果、后来者收到 window closed；本方案只在 Execute 里关窗口。所以等待结束到 Execute 拿锁之间，确认和拒绝可能都返回 `recorded`，但只有一个生效，回执会误导调用方（`src/purchase-order-flow.ts:278-303`）。
- `executeLoadChannels` 多余：只用了 `size` 和 `results`，不读 pending 消息。`RecordFulfilmentHandoffFailure` 失败后仍输出 `confirmed`，只记一个状态，没有补偿或告警。这是合理的业务选择，但 rubric 没覆盖。
- rubric 漏掉的点：第 2、3 条和 skill 的 RouteResponseBeforeExpiry 设计有冲突，应该改成允许"窗口关闭前已被接受的回答"；也没有检查 RPC 回执是否如实（窗口锁是否由 RPC 关闭）。
- 避免偏离应遵循的 skill 指引：`references/core/patterns.md` 的 Decision with Deadline 和 "Close a reply window with an Attribute lock"，要求 RPC 发布时同时关闭窗口。
- 测试 deadline 分支用 `skipTimer`，没有缩短业务时长，符合 skill。

rubric_passed/rubric_total = 13/13
