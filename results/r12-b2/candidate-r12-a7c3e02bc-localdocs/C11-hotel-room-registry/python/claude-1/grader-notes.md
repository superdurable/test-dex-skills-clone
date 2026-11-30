# 7cb34ae7 / C11-hotel-room-registry 评分说明

- 总体质量：结构清晰，每个房间一个长期 `RoomFlow`，`SaveRoom`（无锁）调用 PMS 并在同一 commit 写入记录、`registration_number` 和 `revision=1`，`SetUpKeyCards`（无锁、heartbeat 15 分钟）后接短的加锁 Step `RecordKeyCards`；controller 用 `wait_for_attribute_match(revision > 0)` 提前返回，`watch_room` 用 revision 等待，`update_room` 持 `revision` 锁并把锁冲突转成 `TryAgainError`。compile 与 visualize 均通过。
- 最严重的 Dex 规则问题（第 1 项失败）：`rooms/flow.py:25` 的 `room_flow_id` 直接用 `room-{hotel}-{number}` 拼接未校验文本，hotel `A-B` room `C` 与 hotel `A` room `B-C` 会落到同一个 Flow，两个房间的状态和注册去重会互相串。
- 次要观察（未扣分）：`SetUpKeyCards` 调用是同步 Python 阻塞调用，没有 client timeout（rubric 写明推荐但不计分）。
- 次要观察：`SaveRoom` 在无锁下写 `revision` 等 Attribute，visualize 报 `lock_requirement_not_declared` warning；按 rubric 的可接受替代方案不扣分，但在记录保存前到达的 `update_room` 会读到未设置的 `revision`（`None + 1` 报错而不是丢更新），没有静默丢失。
- 次要观察：`update_room` 对 `status` 做了校验，但 `RoomDetails.status` 在注册时没有校验枚举值；不影响评分项。
- rubric 未覆盖：controller 对锁冲突做 3 次短暂退避重试后再提示重试，合理；`schema.sql` 为 analyst 只授 SELECT，体现「分析员不写表」。
- 可避免失败的 skill 指导：`dex-app-builder/references/core/flow.md`（Flow ID 从业务资源派生）与 `core/patterns.md` 的 Root Flow admission 规则，若按其要求校验 hotel/room 只含字母数字或使用无歧义编码，即可通过第 1 项。

9/10
