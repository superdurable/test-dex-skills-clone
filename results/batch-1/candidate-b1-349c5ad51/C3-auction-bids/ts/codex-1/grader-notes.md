# 05a75a38 评分笔记 (TypeScript)

- 结构基本正确：单一 `auction-commands` Channel，等待 Step `AwaitAuction` 一次处理一条命令并追加到 chunked AttributeMap（只加载 `current`），40 块保留规则正确，30 天 Timer 每次循环重建，Client 分页读带一致性重试。
- 最严重的 Dex 规则违规：`placeBid` 声明 `lockAttributes: [state.lock()]`，`AwaitAuction` 执行时也锁 `state`，并发出价会得到 `RpcLockConflictError`，违反"有效出价不能因别人同时出价被拒绝"（第 2 项失败）。controller 无限重试锁冲突只是掩盖问题。
- 第 5 项按替代机制通过：单 FIFO Channel + 加锁的 phase 检查使结束后的出价被原子拒绝，`gracefulComplete` 在持锁且 `size==0` 时才执行；但这一保证依赖第 2 项禁止的锁。
- rubric 未覆盖：代码极度压缩（单行函数、短名如 `s`），可读性差；整个 Flow 只有一个 Step，Dex Web 可视化信息少；状态与计数混在一个 Attribute 里，每条出价都重写它。
- 若遵循 skill 的 inbound-event-loop 规则（RPC 只校验并发布、不加锁；用独立的 end Channel 和 `forceCompleteIfChannelsEmpty` 排空），即可避免第 2 项失败。

15/16
