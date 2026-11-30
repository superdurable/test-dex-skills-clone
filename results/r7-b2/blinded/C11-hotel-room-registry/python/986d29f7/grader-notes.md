# 986d29f7 / C11-hotel-room-registry 评分说明

- 总体质量较好：每个房间一个长期 `RoomFlow`，Flow ID `room-{hotel}.{room}`，标识只允许 `[A-Za-z0-9_]`，可以无歧义拆分；`apply_room_change` RPC 用 `VERSION.lock()` 加 expected_version 检查；`watch_room` 等待 `version > shown`；Attribute Store 投影和 `config_override` 选 store 都正确；compile 和 visualize 都通过。
- 最严重的 Dex 规则问题（item 4）：controller 在 `start_flow` 之前直接调用 PMS（`controller.py:99-103`），再把注册号作为 start input 和初始 Attribute 传给 Flow（`controller.py:104,119`）。外部调用发生在 Flow 之外，PMS 调用没有 Dex 的重试和持久性保证，"saved 后立即返回"的 wait 模式完全没有用到（没有 `wait_for_step_completion` 或 `wait_for_attribute_match`）。rubric 把这种做法明确列为 fail。
- 对应的 skill 指导：外部调用放进 Step 的 Execute（第一个 Step 用来自 Flow ID 的幂等 reference 调 PMS，并写入记录和 revision），controller 按 python error-handling 的说明"For a completed-work promise, follow the start with a bounded `wait_for_attribute_match` or `wait_for_step_completion`"等待。
- rubric 没有覆盖的地方（好的方面）：key-card 结果由单独加锁的短 Step `RecordKeyCards` 提交，慢调用不持有锁；重试耗尽时有失败路由记录 `failed`，并且同样递增 version；`last_cleaned_at` 在 RPC 里取当前时间，属于合理设计。
- rubric 没有覆盖的地方（不好的方面）：README 承认"different details 仍会先调用一次 PMS"，也就是说被拒绝的注册请求也会产生外部副作用；request_id 摘要不含注册号，但注册号由 reference 决定，所以没有影响。`SetUpKeyCards` 里的 `asyncio.wait_for(15 min)` 和 Step 的超时设置有些重复，但不算错误。
- visualize 的 4 个 `lock_requirement_not_declared` warning 只是提示，RPC 已经用 VERSION 锁串行化，不影响评分。
- 得分：9/10
