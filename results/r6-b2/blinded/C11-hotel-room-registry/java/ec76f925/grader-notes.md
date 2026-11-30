# C11 ec76f925 评分笔记（Java）

- 整体质量较高：每个房间一个长期 `RoomFlow`，Flow ID 由校验过的 hotelCode（不含 `-`）和 roomNumber 组成；Request ID 是全部登记字段的 SHA-256，`ignoreAlreadyStarted` + `IdReusePolicy.DISALLOW`，冲突转成拒绝；所有写入者共用 `room_lock`，每次变更都递增 `revision`；`watchRoom` 用 `waitForAttributeMatch(revision > shown)` 再读；compile 和 visualize 都通过。
- PMS 调用在第一个 Step 的 Execute 里，引用用 Flow ID（幂等）；key-card Step 设了 20 分钟 method/heartbeat timeout、3 次重试和总时长，失败走 `RecordKeyCardSetupFailure`，`deadEnd` 让 Flow 保持打开。
- 最严重的问题（item 4 失败）：登记等待的是 `revision > 0`，但 `applyRoomChange` 在 revision 0（编号尚未保存）时也会接受 `expectedRevision=0` 的修改并把 revision 推到 1。PMS 调用的几秒内有设备改房间，`registerRoom` 就会返回 REGISTERED 但 `registrationNumber` 为 null。等待的 Attribute 不只在保存编号的那次 commit 里写，不能证明编号已保存。修复：RPC 在 revision 0 时拒绝，或者直接等 `registration_number` 被设置，或者 `waitForStepCompletion(SaveRegistrationNumber)`。
- 设计偏差（不扣分）：记录本身作为 initial Attributes 随 StartFlow 一起提交，第一个 Step 只调 PMS，再由单独的 `SaveRegistrationNumber` 加锁写编号，这是合法的替代方案；编号来自 Flow，不是 start input。
- rubric 没覆盖的问题：`changeRoom`/`readRoom`/`watchRoom` 不重新校验 hotelCode，`/rooms/A-B/C/changes` 会落到 hotel A room B-C（`roomFlowId` 本身不校验，参考实现会在这里抛异常）；room 号允许 `-`，PG rowKey `room-{hotel_code}-{room_number}` 的拆分依赖 hotel 不含 `-`，未见 live 验证说明。
- rubric 没覆盖的优点：`expectedRevision` 检查同时拒绝陈旧画面的修改；PMS Step 的重试策略很明确；HTTP 控制器覆盖了所有用户操作。
- 小问题：锁冲突时控制器自动重试 3 次再返回 TRY_AGAIN，题目只要求告诉用户重试；因为有 expectedRevision 检查，不会覆盖更新，所以不扣分。
- 可避免失败的 skill 指引：dex-app-builder `references/core/error-handling.md`（约第 97 行）：提前返回时等"保存后才发布的 Attribute 值"或等那个 Step 完成（`waitForStepCompletion`，`patterns.md` 的 Responsive Step completion）；等一个别处也会写的通用 revision 不满足这一点。

rubric_passed/rubric_total: 9/10
