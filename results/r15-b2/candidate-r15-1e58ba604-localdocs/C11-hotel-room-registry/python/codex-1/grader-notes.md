# 53edf13a / C11-hotel-room-registry 评分说明

- 整体质量高：每个房间一个 `RoomFlow`，Flow ID 用 sha256(JSON) 编码，没有歧义。PMS 调用放在不加锁的 `GetRegistrationNumber`。短的加锁 Step `SaveRegistration` 在一次 commit 里写入登记号和 `revision=1`。key-card 调用不持锁，`SaveKeyCards` 在 revision 锁下合并结果并递增 revision。RPC 加 revision 锁，还做 expected revision 检查。watch 用 `wait_for_attribute_match(revision > seen)`。
- 最严重的 Dex 规则问题：`SetupKeyCards` 的 failure route 到 `RetryKeyCards`，后者等 1 分钟 Timer 后又 `go_to(SetupKeyCards)`（room_flow.py:185, 214-219）。这是没有上限的重试循环：永远不放弃，也不记录失败。永久错误（例如 4xx）会无限期静默重试，房间上也看不到错误。PMS 的 `RetryRegistration` 是同样的循环。按 SKILL.md "Keep trying an unreliable call for up to a time" 和 step.md 的 Time bounds，正确做法是 retry total duration 加一个处理失败的 failure route（例如记录 `key_card_error`），而不是绕回去重试。
- 第 6 项没有用 Request ID。它把完整登记内容作为 initial Attribute `original_registration`，配合 `DISALLOW`，在 AlreadyStarted 分支读出来比较。core/error-handling.md 认可这种在 AlreadyStarted 分支读状态、核对请求身份的做法，所以判通过。服务日志也显示每个房间只做了一次 key-card setup。
- 偏离 skill 的地方（不扣分）：`register` 在 start 和 wait 之间多读了一次 Attribute（controller.py:91-94）。error-handling.md 写的是 "Add no read between the start and the wait"。这次读不影响正确性，但多一次往返。另外 start 没有稳定的 Request ID，传输层未知结果的重试靠比较 ORIGINAL 兜底，结果仍然正确。
- 超时处理良好：Python async 下 `asyncio.timeout(510)` 加 httpx timeout，能观察到取消，在 9 分钟的 method/heartbeat timeout 之内。
- rubric 没覆盖的点：`refresh_projection` RPC 可以在 Attribute Store 的重试窗口过期后重新投影当前状态，考虑周到。`revision` 和 `registration_number` 也做了投影（属于可接受的备选）。attribute-store.yaml 没写 rowKey，表用 flow_id 作主键，rubric 不要求。visualize 的 `unused_resource` 警告来自通过 helper 访问 Attribute，不是 schema 缺失。
- 如果遵循 SKILL.md 中 "retry total duration plus an Execute failure route that proceeds to a Step that handles the failure" 这一条，第 5 项可以避免失败。

9/10
