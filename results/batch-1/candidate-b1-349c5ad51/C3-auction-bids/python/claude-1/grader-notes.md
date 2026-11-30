# b210f33d 评分笔记 (Python)

- 整体质量高：无锁 `place_bid` 发布到 Channel，`CollectBids` 单消费者批量追加到 chunked AttributeMap（只加载 `current`），40 个归档 chunk 的保留规则和 `oldest-retained-sequence` 正确，Client 分页读一致性处理细致。
- 最严重的 Dex 规则问题：结束路径用"读 `pending_messages` 快照再 `graceful_complete`"代替 `force_complete_if_channels_empty`，检查与完成不是原子的。卖家结束路径依赖 `place_bid` 无锁读取 `OUTCOME` 拒绝新出价，同样有窗口；30 天到期的 UNSOLD 路径完全没有拒绝，`CloseLot` 加载快照后才提交的出价会随 Flow 完成丢失。第 5 项因此不通过。
- 设计上把 `OUTCOME` 在 `end_auction` RPC 里提前写入（带锁），状态在排空前就显示 ended，可以接受但与"由 Step 记录结束"的形状不同。
- rubric 没覆盖的：`MAX_BIDS_PER_BATCH=500` 限制单次提交大小，好；读路径对并发归档做了重试校验，好。
- 若遵循 skill `dex-sdk/references/core/channel.md`（"Drain a Channel before a graceful close ... with ForceCompleteIfChannelsEmpty"）和 `core/patterns.md` 的 "Replies after the resolution" 规则，即可避免第 5 项失败。

15/16
