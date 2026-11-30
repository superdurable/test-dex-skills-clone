# C11 b283ecc4 评分笔记

- 整体质量高：每个房间一个长寿命 `RoomFlow`，Flow ID `room.<hotel>.<room>` 且标识符校验排除了分隔符 `.`；注册 Step 不持锁调用 PMS 并在同一 commit 写入 `state` 快照和 `revision=1`，controller 用 `waitForAttributeMatch(revision > 0)` 早返回；更新 RPC 持 `state` 锁并带 expectedRevision 检查；key-card Step 在同一把锁下递增 revision。
- 没有发现严重的 Dex 规则违反。
- 设计取舍 1（item 5）：key-card 被建模成“提交 + 持久 Timer + 短的加锁写入 Step”，fake `beginSetup` 在提交时就返回结果和延迟。Dex 角度是正确的异步设计（无长时间静默调用，heartbeat 默认值不会误杀），但真实服务在提交时拿不到结果，接入真实系统时 `FinishKeyCardSetup` 应改为按 Flow ID reference 查询状态。rubric 没覆盖这种“结果在提交时已知”的建模简化。
- 设计取舍 2（item 2）：投影的是单个 JSON 快照 Attribute 到 `room_states.state` jsonb 列，分析师需要用 JSON 运算符查询；需求满足，但不如每字段一列好用。rubric 只列出字段，没有说明快照式投影是否可接受。
- PMS 调用是 Java 阻塞调用，fake 接口没有 client timeout（rubric 说明推荐但不计分）。
- `SaveRegistration` 不持锁写 `state`，而 RPC 持 `state` 锁；因 RPC 在 `state` 为空时直接拒绝，不会丢更新，符合 rubric 的可接受替代方案。
- `resyncRoom` 原值重写快照且不递增 revision，内容不变，不影响刷新语义。
- 相关 skill 指引：`core/attribute.md` Locks 一节（外部调用不放在持 RPC 共享锁的 Execute 中）和 `java/error-handling.md` Idempotent start 都被正确遵循。

10/10
