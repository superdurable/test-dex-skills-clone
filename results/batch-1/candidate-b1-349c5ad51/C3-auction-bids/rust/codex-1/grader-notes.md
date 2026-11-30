# af3fc5b0 评分笔记 (Rust)

- 整体结构正确：单一 `commands` Channel、单一等待 Step `AwaitCommand` 按顺序追加到 chunked AttributeMap（只加载 `current`），40 页保留规则正确，30 天 Timer 每次循环重建，Client 分页读正确。
- 最严重的 Dex 规则违规：`PlaceBid` RPC 锁 `STATUS`，`AwaitCommand` 执行时也锁 `STATUS`，并发出价和 Step 执行期间的出价会得到 `RpcLockConflict`，违反"有效出价不能因为别人同时出价被拒绝"（第 2 项失败）。controller 无限重试锁冲突只是掩盖问题。
- 第 5 项按替代机制通过：单 FIFO Channel 保证结束前的出价排在 Close 前面，加锁的状态检查让结束后的出价被原子拒绝；但这一保证正是建立在第 2 项禁止的锁上。
- rubric 未覆盖：记录的 bid 没有序号字段，只靠位置推算；`Initialize` 每次把 INDEX 重置为默认值（只在启动时执行一次，无害）。
- 若遵循 skill 的 inbound-event-loop 规则（RPC 只校验并发布，不加锁；等待 Step 是唯一写者，用 `force_complete_if_channels_empty` 排空），即可避免第 2 项失败。

15/16
