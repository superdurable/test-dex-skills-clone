# C11 4867ce08 评分笔记

- 整体质量高：每个房间一个 `RoomFlow`，PMS 调用放在无锁的 `RequestRegistrationNumber`，短的加锁 Step `StoreRegistrationNumber` 在同一 commit 写入号码、`registered=1` 和 `revision`；key-card 调用不持锁，结果由加锁短 Step 写回并推进 `revision`；`dead_end()` 让 Flow 保持打开。
- 去重设计正确：Request ID 是全部注册字段的 sha256，配合 `ignore_already_started` 和默认 reuse policy；不同详情时把 `FlowAlreadyStartedError` 转成拒绝。services-log 显示每个房间每个 endpoint 只有一次调用、一个 reference。
- 并发：`change_room` 持 revision 锁，`lock_wait=3s`；遇到 `RpcLockConflictError` 时 controller 用同一 request ID 做有界退避重试，之后返回 "try again"；另外支持 `expected_revision` 检查。
- 最严重的问题（rubric 未扣分）：`controller.py:122-128` 靠匹配错误文本 "unknown Attribute Store" 判断失败，然后不带 Attribute Store 重新启动 Flow。这样该房间会永久不投影到 `room_states`，只记一条 warning。`DexServiceError` 的 docstring 明确要求不要匹配 human-readable detail；skill `references/core/attribute.md`（Attribute Store sync）说 store 在启动时选定，且 Dex 不 backfill，所以应让配置错误直接失败。
- 次要：`change_room` 在 RPC 里用 `datetime.now()` 写 `last_cleaned_at`。RPC 只在调用时运行，不违反规则，但业务时间更适合由设备传入（参考答案是这样做的）。
- 次要：初始 Attribute `revision=1` 让 `change_room` 在号码保存前就能成功，SQL 行也可能先出现而没有登记号；参考答案在 revision 0 时拒绝修改。
- 次要：`room_number` 允许包含 `~`。Flow ID 仍然是单射的（hotel 不含 `~`），但 `rowKey` 模板按 `~` 拆分时，列值是否正确取决于 server 的解析方式。
- 次要：key-card 重试耗尽（6h）后没有 failure route，Flow 会失败，房间不能再修改；rubric 不要求，参考答案会记录错误并保持房间打开。
- 客户端超时齐全：httpx async 调用，PMS 30s，key-card 9 分钟，都在 Step 的 method/heartbeat timeout（10 分钟）以内，也支持 asyncio cancellation。
- rubric 漏掉的点：没有检查 Attribute Store 的降级启动，也没有检查 rowKey 和 Flow ID 编码能否互相还原。
- visualize 的 `registration_lock_unresolved` 和 `start_input_unresolved` 警告来自 analyzer 无法解析跨文件导入的 `REVISION` 和 `RoomDetails`，不影响正确性。把 Attribute 和输入类型定义在 Flow 文件里可以消除这些警告。

rubric_passed/rubric_total: 10/10
