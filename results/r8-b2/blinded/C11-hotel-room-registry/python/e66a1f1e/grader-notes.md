# C11 e66a1f1e 评分说明

- 总体质量高：每个房间一个长期 `RoomFlow`，Flow ID 用 `sha256(json([hotel_code, room_number]))`，编码无歧义；`CommitRegistration` 不持锁，在 Execute 中以 `<flowId>:pms-registration` 调 PMS，把记录和 `revision=1` 同一 commit 保存，然后进入 `ProvisionKeyCards`；controller 用 `wait_for_attribute_match(revision > 0)` 等待保存。
- 启动身份正确：`DISALLOW` + 完整注册明细的 Request ID + `ignore_already_started`，`FlowAlreadyStartedError` 转为拒绝。
- 并发：唯一的更新 RPC `change_room` 持 `ROOM_STATE` 锁，并检查 `expected_revision`；锁冲突、旧 revision 都告诉用户重试。key-card 结果由单独的短锁 Step `SaveKeyCards` 写入并递增 revision。
- 最严重的 Dex 规则问题：无硬性违规。风险最大的是 `ProvisionKeyCards` 的 method/heartbeat timeout 只有 5 分钟，需求是“several minutes”，fake 只模拟 3 分钟（controller 限制 delay < 300s）；真实 setup 超过 5 分钟就会被 Dex 判为失败重试。参考答案用 15 分钟。skills `core/step.md`（Timeouts、Heartbeats）要求 timeout 覆盖健康调用，留更大余量或后台 heartbeat 更稳。
- 设计取舍：所有房间字段放在一个复合 Attribute `room_state` 中投影到 jsonb，用 generated columns 拆列。可用且已验证，但每次改动都重写整个值，列映射依赖 JSON 结构；rubric 没有区分这一点。
- `CommitRegistration` 不持锁写 `ROOM_STATE`，依赖 RPC 在 room 为 None 时不写入来避免竞争，正确但隐含；`REVISION` 只是 `room_state.revision` 的镜像，用于 Attribute match，合理。
- rubric 未覆盖的优点：key-card 重试耗尽后 `RecordKeyCardFailure` 记录失败并保持房间可编辑；RPC 支持 `request_id` 幂等重放；README 写清 SQL 只读权限。
- rubric 未覆盖的缺点：没有 row key 模板，`room_states` 主键是哈希 Flow ID，分析师需用 generated columns 查询（可接受）。
- 10/10
