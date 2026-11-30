# b0f438ac / C11-hotel-room-registry 评分笔记

- 整体质量高：一个 `RoomFlow` 对应一个房间，Flow ID `room~{hotel}~{room}`，标识符用正则排除了分隔符 `~`；注册分为无锁的 `RegisterRoom`（PMS 调用，reference 是 Flow ID）和加 revision 锁的 `SaveRoom`（同一 commit 写入 registration number 和 `revision=1`），controller 用 `wait_for_attribute_match(revision > 0)` 提前返回，满足第 4 项。
- 钥匙卡调用在无锁的 `ProvisionKeyCard` 中执行，`heartbeat_timeout`/`execute_method_timeout` 设为 6 分钟；结果由加锁的 `SaveKeyCard` 写入并递增 revision，最后 `dead_end()` 让 Flow 保持打开，与参考设计一致。
- 准入使用 sha256 Request ID + `ignore_already_started` + `DISALLOW`，`FlowAlreadyStartedError` 转成拒绝；更新 RPC 加 revision 锁，并带 expected-revision 检查，锁冲突和过期都提示 "try again"。
- 没有发现严重的 Dex 规则违反。
- rubric 没覆盖的风险：(1) 6 分钟的 method/heartbeat timeout 只比 stub 的上限 300s 多一点；真实 provider 如果"几分钟"超过 6 分钟，健康调用会被判超时，也没有失败路由（rubric 不要求）。按 skill 中 heartbeat/timeout 指导留更大余量或后台 heartbeat 会更稳。(2) `schema.sql` 把字符串 Attribute `last_cleaned_at` 映射成 `timestamptz` 列；参考说明 server 把字符串映射到字符列，这一列的投影可能写入失败（没有实跑，未验证）。(3) 钥匙卡 Step 没有显式重试预算，用默认策略即可通过。
- Python 用的是 async handler（`allow_async_handlers=True`），method timeout 可以通过 asyncio 取消生效，所以不涉及阻塞调用缺少 client timeout 的问题。
- 好的一面：`revision` 也做了投影（可接受）；watch 遇到 `UNAVAILABLE` 时退避重连，而不是固定间隔重读。
- rubric_passed/rubric_total = 10/10
