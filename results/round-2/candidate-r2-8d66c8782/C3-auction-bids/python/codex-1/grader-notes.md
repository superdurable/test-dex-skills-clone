# 0d6e0ad9 评分笔记

- 整体质量：较好。采用 inbound event loop 结构：RPC 校验后无锁 publish，单个等待 Step 消费、按 50 条分块写 AttributeMap、30 天 Timer 每轮重建、结束用 force_complete_if_channels_empty 排空。bid 与 close 共用一个 FIFO Channel，顺序语义天然成立。
- 最严重的 Dex 规则问题：AwaitAuction 与 get_bid_page 都加载整张 AttributeMap（auction.py:43, 112）。违反 skills `core/step.md:183` 与 `core/attribute.md:32`“key 已知时选择精确 instance，只有枚举时才加载整张 map”。保留窗口使其有界，但每次追加和每次读页都搬运约 2,050 条。
- 修法：按参考做法用固定 `current` instance 加 `execute_load_attribute_map_instances`；读页用 `RPCInvokeOptions(load_attribute_map_instances=...)` 或 Client 精确 instance 读取（`python/patterns.md:31`）。静态 StepOptions 无法指定按序号命名的 chunk，因此需要固定的 current instance 或 tail Attribute。
- rubric 未覆盖：金额用整数 cents 而非美元（可接受）；无人出价结束时 STATE 中不写 inactive，靠运行状态推断；README 对 Timer 在 Worker 处理时才重置的说明诚实。
- 客观结果：compile pass，visualize pass。
- 14/16
