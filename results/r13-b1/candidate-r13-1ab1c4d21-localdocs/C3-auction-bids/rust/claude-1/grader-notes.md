# bb1fcb8b / C3-auction-bids 评分笔记

- 总体：设计清晰，`LotFlow` 用一个 FIFO Channel `lot-events` 同时承载 bid 和 End，单一 Step `DrainLotEvents` 是唯一消费者和写入者，`force_complete_if_channels_empty` 保证 End 后不丢 bid；30 天 Timer 每轮重新注册，`has_any_timer_fired` 走 Unsold；controller 用稳定 request ID 重试，refusal 原因回传。编译通过。
- 最严重的 Dex 规则问题：`DrainLotEvents` 用 `execute_load_attribute_map(&BID_CHUNKS)`（`src/lot.rs:208`）、`GetLotView` 用 `load_attribute_map(&BID_CHUNKS)`（`src/lot.rs:137`），每次 append 和每次翻页都加载整个 map（约 41 个 chunk、2,000+ 条 bid），违反 "Select exact instances when the keys are known" 规则（item 7、9 失败）。
- `dexcli visualize` 失败：4 个 `dynamic_step_target` 错误（`src/lot.rs:266,273,276,278`），原因是用闭包 `again()` 构造 Step target；README 自述未运行 visualize。
- 单 Channel 合并 bid 和 End：item 5 按"同等保证的替代机制"通过（FIFO 比 AnyOf 声明顺序更强）；item 16 只有一个 Channel 但全部已声明，按设计通过。
- item 8：保留规则正确（删除 index < (next_seq-2000)/50 的整块），但没有 oldest-kept-chunk 状态字段，而是靠枚举 map key 得出下界，这正是需要整 map 加载的根源；按等价保证通过，成本计入 item 7。
- rubric 未覆盖：RPC 在 `lot-status` 为 EndedBySeller 后拒绝新 bid（合理）；Unsold 后迟到 bid 会把状态改回 Open（`lot.rs:239-241`），使 force-complete 的 fallback 有意义，可接受；`at_ms` 来自 RPC 时钟，仅作时间戳，不影响确定性。
- rubric 未覆盖（负面）：Step 每次都 `all_instance_keys` 遍历删除，成本随 map 大小线性增长，但上限有界。
- 可避免失败的 skill 指引：`references/core/step.md:183`（已知 key 时只加载具体 instance，整 map 只用于枚举）配合一个 state Attribute 记录 current chunk 和 oldest kept chunk，就能让 append 只加载当前 chunk；读路径可用 Client `get_attributes` + `AttributeMap::instance`（`references/core/application.md:158`）或 per-invocation `load_attribute_map_instance`；`SKILL.md:471` 和 `references/rust/rust.md:266` 要求交付前修复所有 visualize 错误（应直接用 `StepMovement::to(&DrainLotEvents, ...)` 静态目标）。

14/16
