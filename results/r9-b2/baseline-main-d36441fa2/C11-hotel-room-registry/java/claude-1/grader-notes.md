# C11 597c3737 评分笔记

- 总体：设计整体扎实。每个房间一个长期运行的 `RoomFlow`；无锁的 `RegisterRoom` 用 Flow ID 作 reference 调 PMS，并在同一 commit 里写入记录和 `change_version=1`；controller 先 start，再用 `waitForAttributeMatch(change_version > 0)` 等记录保存。`ProvisionKeyCards` 不持锁，heartbeat timeout 16m 长于 method timeout 15m。RPC 锁 `change_version`，lock conflict 转成 try again；屏幕刷新用 revision 水位等待。compile 和 visualize 都通过。
- 最严重的 Dex 规则问题（第 6 项）：`idReusePolicy(ALLOW_IF_PREVIOUS_FAILED)`（`RoomController.java:67`）。记录已保存的 run 如果之后 failed、canceled 或 terminated，用不同细节再注册不会被拒绝，而是开第二个 run，再做一次 key-card setup，并覆盖 `room_states` 那一行。skill `core/error-handling.md:78` 写明：attach 重试要用"原 run 关闭后仍拒绝新 run"的 policy（默认 policy 或 DISALLOW）。照这条做就能避免。
- 第 1 项：`RoomFlow.flowId` 是不做校验的 `hotel-room` 拼接。只有 register 路径经过 `normalized()` 拒绝 `-`；`change`、`view`、`awaitChange` 直接传原始文本，`change("A-B","C")` 会改到 hotel A、room B-C。reference 在 `roomFlowId` 内部校验，每个入口都受保护。把校验放进 Flow ID 派生函数本身就能避免。
- rubric 未覆盖：Java 阻塞的 `keyCards.setUp` 没有 client timeout（第 5 项要求记录，不计分）。
- rubric 未覆盖：`changeRoom` 用 `Instant.now()` 写 `last_cleaned_at`（`RoomFlow.java:216`），是服务端时间而不是设备上报的业务时间。这不违反 RPC 规则，但 reference 让设备传入 cleanedAt。
- rubric 未覆盖：room number 允许含 `-`。hotel code 不含 `-` 时，rowKey `room-{hotel_code}-{room_number}` 理论上能唯一拆分；server 的实际拆分行为未核实。
- 加分点：额外加了 `edit_revision` 的 stale-view 校验；key-card 失败有 `RecordKeyCardFailure` 路由，在锁下推进 revision。
- visualize 有两条 `start_input_unresolved` warning，原因是 `RoomDetails` 放在单独文件里；reference 把 start input 类型嵌套在 Flow 文件中来避免。

8/10
