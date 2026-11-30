# 63246b11 / C3-auction-bids 评分笔记

- 整体质量高：`place_bid` 无锁校验后发布到 `accepted-bids` Channel；`AwaitBids` 用 `any_of(bids, close, Timer 30d)` 循环，按 Channel 顺序写入 50 条一块的 AttributeMap，只加载 `current`；`FinishLot` 先 drain 再 `force_complete_if_channels_empty`，自环兜底。
- 保留策略：每归档一块就删除第 archived-41 块，`LotState.archived_chunks` 推导最旧保留块，总状态有界（2,000 + 当前块 <50）。
- 读路径用 Client `get_attributes` 只读所需 chunk，带一致性重读；被删除区间返回空页。已核对 SDK 1.45.17：`AttributeMap.get` 对缺失实例返回默认值、`for_range` 省略 `at_least` 时立即就绪、AnyOf 只消费胜出的 Channel 条件。
- 最严重的 Dex 规则问题：无。小瑕疵：AnyOf 中 Timer 在规范顺序里优先于 Channel，若第 30 天恰好同时有新出价，会以 `unsold` 结束（出价仍被 `FinishLot` 记录），结果语义略矛盾；README 已说明。
- `place_bid` 在 `end_auction` 请求后直接拒绝新出价（读 `END_REQUESTED` 无锁），与"结束前接受的出价仍计入"一致，竞态由 `FinishLot` drain 兜住。
- `expire_idle_lot` 依赖 `await_round` 拼 `StepExecutionId`，是测试钩子，把执行序号写进了业务状态，略增耦合但不影响确定性。
- 细则未覆盖：Channel 1,000 条积压上限下的背压处理（controller 对 RESOURCE_EXHAUSTED 退避重试，做得好）；`request_id` 含 title，不影响幂等（有 `ignore_already_started`）。
- 无失败项，无需额外 skill 指引；若要更严谨，可参照 skill `step.md` 关于 AnyOf 平局顺序的说明，在 Timer 分支检查是否有排队出价。

16/16
