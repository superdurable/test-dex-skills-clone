# 03dcc495 / C4-budget-revision 评分说明

- 整体质量高：编译和 `dexcli visualize` 都通过；token Channel 临界区设计正确，`startRound` 只发布一次 token，`takeTurn` 用 `ForOne` 交接，所有出口（成功、withdrawn、每个 Step 重试耗尽、审批失败）都汇到 `concludeAdjustment`，并只在 `HoldsToken` 时发回 token。
- 没有发现严重的 Dex 规则违反。WaitFor 都只等 Channel；外部调用都在 Execute 里，并带按 FlowID/index/stage 生成的 idempotency key。
- 和参考答案的差异（都按等价机制给了通过）：withdrawn 和失败路径不在同一个 Execute 里发回 token，而是先转到 `concludeAdjustment`，多一个 durable Step，保证相同；开始时间记录在 handoff Execute（已持有 token）里，不在 compute。
- 次要问题：`concludeAdjustment` 和 `takeTurn` 用默认重试策略，`concludeAdjustment` 本身没有失败路由（只有 Attribute 写和 Channel 发布，风险很低）；`concludeAdjustment` 同时用于持有和不持有 token 的路径，靠 `HoldsToken` 布尔字段区分，可读性略差，但每个调用点都设对了。
- 审批不通过也记为 failed（stage approval），README 写明了这个假设，合理。
- rubric 没覆盖的优点：有查询型 RPC `GetRoundState` 读实时进度；controller 的 start 带内容摘要 RequestID，可以幂等重试；Worker 的 `MaxConcurrentTasks` 考虑了长时间审批占用执行槽，README 说明了约 250 个部门的上限。
- rubric 没覆盖的缺点：controller 通过 RPC 读报告，没有直接读 typed completion output，rubric 允许读 Attribute，所以仍通过。
- 没有失败项，所以不需要指出哪条 skill 指引能避免失败。

14/14
