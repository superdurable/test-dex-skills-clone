# f712e1b4 / C7-adoption-withdrawal 评分笔记

- 总体：质量高，compile 和 visualize 都通过。采用 rubric 允许的替代设计：`StartHomeVisit` 用 Client 以稳定 ID `visit-<application number>` 启动顶层 `HomeVisitFlow`，结果经 `record_visit_report` RPC 发到 `VISIT_REPORTS` Channel，另有每日 Timer 加 `ReconcileHomeVisit` 兜底（处理被别处停止或结束的 visit）。
- 撤回优先：两个 RPC 和两个结束 Step 共用 `STATUS` lock，Execute 先查 `WITHDRAWAL_REQUESTED`；`WITHDRAWALS` 在 `AnyOf` 里排在前面。满足定义 (b)，而且更强：Timer 抢先触发时也是撤回赢。
- 停止 visit：先在加锁的 Step 里把状态写成 withdrawn，再由不加锁的 `StopHomeVisit` 在 Execute 里 `stop_flow`；not found、not active、closing 都按已结束处理。21 天上限用 `StartFlowOptions(timeout, HANDLER)` 加 `handle_timeout` 实现，partner 直接启动时也一样。
- 最值得注意的问题（未扣分）：`decide_application` 已回 "received" 之后、Step 执行之前，撤回仍会被接受并胜出。counselor 被告知已收到，结果却是 withdrawn。"决定之后的撤回不改变任何东西"只在 Step 消费决定之后才成立。这和 reference 的语义一致；README 把 same moment 定义为撤回在 Step 加锁快照之前提交，调用方需要读状态才能知道结果。
- 其他小问题：撤回如果发生在 `StartHomeVisit` 之前，visit 仍会先启动再被停止，而且 visit 首轮会立即调用 visit service；21 天上限依赖所有启动方都用 `start_home_visit`（README 已说明）。Client 通过 `_LateClient` 晚绑定加 `type: ignore` 注入，做法和 reference 一样，但类型不安全。
- rubric 没覆盖到的：好的方面有 visit 编号被别人占用时拒绝认领（`visit_start_rejected`）、visit 的重试和停止 API、demo 覆盖全部路径。坏的方面是回报链路（visit 回调 RPC 加每日轮询）比 SubFlow 复杂；item 2 要求结果作为 visit 的 Flow output 被读到，这里实际走的是 Channel 和 Attribute，按 item 1 允许的替代设计放行。
- 技能指引：patterns.md 的 "Cancel with child Flows"（撤回条件放第一位、从撤回路径停止子 Flow、子 Flow 自带 timeout）都遵守了；channel.md 说撤回 Channel 在决定定案后不 drain，这里 Flow 直接结束，也符合。
- 没有发现违反 Dex 规则的问题。

14/14
