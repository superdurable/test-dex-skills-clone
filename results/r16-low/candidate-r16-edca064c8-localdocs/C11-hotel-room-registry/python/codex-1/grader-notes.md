# C11 / b3a8da86 评分说明

- 整体质量较高：Flow ID 用 sha256 编码，PMS 调用在无锁 Step 中、随后短的加锁 Step 保存记录并在同一次 commit 写 revision=1；controller 用 `wait_for_attribute_match(REVISION > 0)` 提前返回；重复注册用 request ID + `FlowAlreadyStartedError` + Dex 内 `original_registration` 比较来拒绝；编辑 RPC 加锁并检查 expected revision；屏幕刷新用 revision 匹配。
- 最严重的 Dex 规则问题：`SetupKeyCards` 执行失败后经 `RetryKeyCards`（1 分钟 Timer）重新进入 `SetupKeyCards`，没有持久的轮次上限（Attribute 或 Step input 里的计数、Flow timeout 或截止 Timer），每轮又拿到新的 retry 预算，形成无界重试循环（`room_flow.py:121,154-160`）。item 5 因此失败。
- objective 的 compile=fail 来自 harness 导入 `.verification/clean-env/.../hotel_rooms/room_flow.py` 这个副本的点号路径，主源码 `hotel_rooms/room_flow.py` 的 visualize 通过；照 job.json 记录，不影响 rubric。
- rubric 未覆盖的问题：`sync_room` RPC 重写同一个 `room_state` 但不递增 revision，用途含糊（"requeue SQL projection"），属于多余设计；`watch` 首次读取时若注册尚未保存会抛 `RoomError` 直接退出，没有等待；`last_cleaned_at` 和 `key_cards` 在 `schema.sql` 里没有生成列，只在 jsonb 中。
- rubric 未覆盖的优点：key-card 请求用 async httpx，能接收取消，并设置 500s 客户端超时；`SaveKeyCards` 在锁下读最新状态再合并，不覆盖员工的编辑；编辑用 request ID 去重。
- 若遵循 skill 中关于 Execute 失败路由必须有持久上限的规则（失败路由重新进入同一外部调用 Step 时，用 Attribute 计数或截止 Timer 限制轮次），即可避免 item 5 失败；或者直接依赖默认 retry policy（4 小时总时长）并在耗尽后记录错误、保持房间开放。

9/10
