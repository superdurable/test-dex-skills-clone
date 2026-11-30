# d76f4ef7 评分笔记

- 整体质量：高。用 `pending-decider` 作准入锁，决定 RPC 原子地检查并清空它，再发布到角色专属 Channel；经理等待为 `AnyOf(Channel, Timer(3d))`，Timer 带 ConditionID，Execute 处理了“决定已接受但 Timer 同时触发”的竞争（GoTo 自身消费已排队的决定）。付款重试 48h 后转为等待人工重试，有真实服务器上的集成测试（用 SkipTimer，不缩短期限）。
- 失分（10）：决定 RPC 只把 `pending-decider` 设为 none，`status` 仍为 `awaiting-manager`，要等 `awaitManagerDecision` 的 Execute 和 `applyDecision` 两个 Step 之后才变为 approved 或 rejected；自动批准路径在 `applyDecision` 之前 `status` 未设置。决定刚被接受时读到的状态与事实不符，状态没有由引起变化的 RPC 写入。
- 最严重的 Dex 规则问题：同上，属于 read-after-write 一致性问题。skill client.md 的强一致读适用于 RPC 写，所以应在 RPC 中直接写 decided 状态。
- rubric 未覆盖：拒绝通过 `DecisionReceipt` 告知，原因码细致（已升级、未升级、非本人经理）；额外的 `RetryPayment` 人工动作和 `payment-issue` 可见性是加分项。
- 可避免失败的 skill 指引：client.md 的 read-after-write 矩阵，以及 patterns 中审批类设计（RPC 在锁内同时写 decided 状态并发布）。

15/16
