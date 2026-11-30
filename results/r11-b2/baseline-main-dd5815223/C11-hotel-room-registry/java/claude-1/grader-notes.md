# f3c08dae 评分笔记（C11-hotel-room-registry，Java）

- 总体质量高：每个房间一个长期 `RoomFlow`，Flow ID `room~{hotel}~{room}`，hotelCode 禁止 `~`，第一段分隔无歧义；所有修改走带 `revision` lock 的 RPC，并附带 `expectedRevision` 检查。
- 注册：`RegisterRoom` 不持锁调用 PMS（reference = Flow ID），在同一个 commit 写入记录、registration number 和 `revision=1`；controller 用 `waitForAttributeMatch(revision>=1)` 等待。这是 rubric 列出的可接受替代方案（在不持锁的调用 Step 里保存）。
- 幂等启动：request ID 取全部注册信息的 SHA-256，配合 `ignoreAlreadyStarted(true)` 和 `DISALLOW`；SDK 1.45.2 只在 request ID 相同时返回已有 run，不同信息走 `FlowAlreadyStartedException` 后被拒绝，符合要求。
- 门卡：heartbeat 和 method timeout 都是 30 分钟，能覆盖几分钟的静默调用；失败后进入 `RecordKeyCardFailure`（输入为 null，Step 也不读它），另有 `retryKeyCards` RPC 可以重试，超出要求。
- 没有发现严重的 Dex 规则违反。
- 小问题（不计分）：Java 阻塞调用 `keyCards.setUp` 和 `pms.registrationNumber` 没有客户端超时，只靠 30 分钟/30 秒的 method timeout 限制单次 attempt（skill 建议给不能感知取消的调用加客户端超时）。
- 小问题：roomNumber 不限制 `~`，Flow ID 本身没有歧义，但 Attribute Store 的 rowKey 模板 `room~{hotel_code}~{room_number}` 能否正确拆出含 `~` 的 room_number，要看服务端的解析方式；参考答案只允许字母和数字，更稳妥。
- 小问题：RPC 用 `Instant.now()` 写 `last_cleaned_at`，属于业务时间，不违反规则。
- `dexcli visualize` 给了 2 个 `start_input_unresolved` warning（`RoomDetails` 定义在 `Models.java`），只影响 Dex Web 生成表单，不影响正确性。
- rubric 没覆盖的优点：stale screen 也会被拒绝（expectedRevision）；门卡失败状态可见、可重试。rubric 没覆盖的风险：PMS 一直不可用时注册会无限重试，controller 60 秒后超时，README 有说明。
- 10/10
