# C3-auction-bids / d0a3980f 评分备注

- 整体质量高：`place_bid` 无锁校验后 publish 到 `bids`；`CollectBids` 是唯一消费者和唯一写入者，`AnyOf(bids, close, Timer 30d)` 中 bids 先声明，循环回自身重置 Timer；`ResolveEnded` 和 `ResolveUnsold` 都用 `force_complete_if_channels_empty` 排空 bids；compile 和 visualize 均通过。
- 最严重的 Dex 规则问题：`CollectBids` 用 `StepOptions(execute_load_attribute_maps=(CHUNKS,))` 在每次追加时加载整个 AttributeMap（lot_flow.py:175-176），再用 `get_all_instance_keys` 枚举删除旧 chunk。总量虽被保留规则限制在约 2250 条，但每批 bid 都要读入全部约 9 个 chunk，违反"追加只加载当前 chunk"（第 7 项不通过）。
- 保留规则正确：按 250 条一个 chunk，删除 `max(0, seq-2000)//250` 以下的整 chunk，`LotState.oldest_retained_seq` 在同一次提交中记录。
- 读路径好：Client `get_attributes` 只读所需 chunk 实例，提供稳定游标 `before_seq`，并处理读取期间被删的 chunk（重新计算）。
- rubric 未覆盖的小问题：Timer 已触发、`ResolveUnsold` 将以 unsold 结束时，卖家调用 `end_auction` 仍会设置 `CLOSING` 并返回 accepted；`get_status` 会报告 `ended_by_seller`，与完成输出 `unsold` 不一致（app.py:215-216）。
- rubric 未覆盖的冗余点：控制器对无锁 RPC 做 `RpcLockConflictError` 重试，没有坏处但多余；额外的 `RECORDED` Attribute 只为测试等待用，无害。
- 避免失败的 skill 指引：dex-app-builder/SKILL.md:243 "An append loads only the current chunk ... never the whole map" 和 core/step.md:187 "Select exact instances when the keys are known. Select the whole map only to enumerate it"。改用固定的 `current` 实例加 `execute_load_attribute_map_instances`，并用 state 中的 oldest chunk 索引直接删除，不枚举 keys，即可通过。
- 15/16
