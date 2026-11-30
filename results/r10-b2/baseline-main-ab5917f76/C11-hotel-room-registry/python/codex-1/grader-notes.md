# C11 run 102cc84f 评分笔记

- 整体质量高：每个房间一个长期 `HotelRoom` Flow，Flow ID 用 `sha256` 编码 hotel code 和 room number，不会混淆；先在无锁的 `RequestRegistrationNumber` 里用 `flow_id` 作为 reference 调 PMS，再由持 revision lock 的 `SaveRegisteredRoom` 一次提交写入记录和 `revision=1`，controller 用 `wait_for_step_completion` 等这个 Step，结构和参考一致。
- 注册去重用 Request ID（完整注册字段的 hash）+ `DISALLOW` + `ignore_already_started`，`FlowAlreadyStartedError` 转成拒绝；更新 RPC 持 revision lock，还带 expected-revision 检查；所有写入方都在同一把锁下递增 revision，`watch` 用 `greater_than(last_seen)` 等待后再读。
- 最严重的问题（不扣分）：`ProvisionKeyCards` 的 `heartbeat_timeout` 和 `execute_method_timeout` 都是 6 分钟，而需求说 key-card 设置要 "several minutes"，调用期间不 heartbeat，余量很薄；skill（dex-app-builder SKILL.md "Silent calls need a higher heartbeat timeout"）要求超过最长静默间隔并留余量，参考用了 15 分钟。若健康调用超过 6 分钟，三次尝试都会超时并进入 `RecordKeyCardFailure`。
- Python async 调用可被 asyncio cancellation 取消，所以没有单独的 client timeout 不算问题。
- `dexcli visualize` 给出 5 个 `lock_requirement_not_declared` 警告：所有写入实际都持 revision lock，行为上无竞态，但没有声明 `writes_require_lock`，分析器无法证明；rubric 没覆盖这一点。
- rubric 未覆盖的好的一面：失败路由 `RecordKeyCardFailure` 记录失败并保持房间可编辑；README 给出只读分析角色的 GRANT；自带本地端到端验证脚本。
- rubric 未覆盖的不足：`attribute-store.yaml` 没有 `rowKey`，SQL 主键 `room_id` 是不透明的 hash（分析师需靠 `hotel_code`/`room_number` 列查询，可接受）；`watch` 在房间未注册时抛 `RoomUnavailable` 而不是等待。
- 没有失败项，因此无需指出对应的 skill 指引。

rubric_passed/rubric_total: 10/10
