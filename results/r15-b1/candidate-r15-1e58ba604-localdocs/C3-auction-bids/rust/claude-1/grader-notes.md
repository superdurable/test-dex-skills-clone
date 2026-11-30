# C3-auction-bids / c358ef87 评分说明

- 整体：Rust 实现，编译和 `dexcli visualize` 都通过。核心形状正确：RPC 只校验并 publish、无锁；单一 waiting Step `CollectBids` 按 Channel 顺序追加、回到自身并重新注册 30 天 Timer；按 50 条分块并删除旧块；controller 用 Client 启动、调用 RPC、读状态。
- 最严重的 Dex 规则问题：结束后不完成 run。`DrainAfterEnd` 永远等待并丢弃消息，run 永不结束（item 4）。更糟的是 End 之后、状态翻转之前发到 `lot-inbox` 的 bid 已经回复 `accepted=true`，随后却被计入 `late_refused` 丢弃，违反"accepted bid must never be lost"（item 5）。
- 用一个 Channel 同时承载 bid 和 End，保证了 end 之前的 bid 先处理，这是可接受的替代；但缺少 `force_complete_if_channels_empty` 加回退到等待 Step 来排空。
- 加载范围：Step 用 `execute_load_attribute_map(&CHUNKS)`，RPC 用 `load_attribute_map(&CHUNKS)`，都加载全部实例（SDK 注释："Loads every current instance"），每批 bid 和每次翻页都读约 2,000 条（item 7、9）。
- 翻页 token 是相对当前 `total_bids` 的页号，新 bid 到达时往回翻会错位或重复（item 9）。
- rubric 没覆盖到的：好的方面有 controller 用固定 request_id 重试、处理 `FlowNotActiveOrNotFound`；`CollectBids` 在 Timer 获胜时仍检查队列，不丢 bid。不好的方面有 controller 本地重复校验，`late_refused` 掩盖了丢失的 bid；`all_instance_keys` 依赖整图加载。
- 可避免失败的 skill 指引：SKILL.md 的 Sequentially chunked AttributeMap 一行（"Appends load only the current chunk, reads load one page"），以及 rust/primitives.md 的 `load_attribute_map_instance(M.load(i))`。另外 core/channel.md 与 control-structures 中关于 `ForceCompleteIfChannelsEmpty` 的"结束时排空 Channel 再完成"指引，可避免 item 4、5。
- 结果：12/16
