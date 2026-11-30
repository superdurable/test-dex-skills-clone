# 382ddc65 / C11-hotel-room-registry 评分说明

- 整体质量高：每个房间一个长期 `RoomFlow`，Flow ID 用 base64url 编码加 `.` 分隔，无歧义；Request ID 取全部登记字段的 sha256，配合 `IdReusePolicy.DISALLOW` 和 `ignore_already_started`，重复登记返回已有房间，不同详情拒绝。
- 第一个 Step `RegisterRoom` 在 Execute 里以 `context.flow_id` 为 reference 调 PMS，同一 commit 写记录、登记号和 `revision=1`；controller 等 `revision > 0` 后读取，符合第 4 项。
- 所有 RPC 和 `RecordKeyCards` 都锁 `room` Attribute，并在同一 commit 递增 `revision`；锁冲突和过期 `expected_revision` 都转成"请重试"；屏幕刷新用 `wait_for_attribute_match(revision > seen)`。
- 最严重的 Dex 规则问题（第 5 项失败）：`SetupKeyCards`（room_flow.py:102-111）用固定 3 分钟 Timer 模拟"需要几分钟"，之后的 key-card 调用 `execute_method_timeout=10s`、heartbeat timeout 用默认值。真实 provider 调用若持续几分钟会被 Dex 截断；固定延时也不是等待 provider 完成的轮询循环。
- 若遵循 dex-app-builder SKILL.md 的 "Long-running Steps set their time budget"（heartbeat timeout 高于最长静默调用，或在短调用循环里发 heartbeat）以及 Polling 模式（有界 WaitFor Timer 循环，每轮一次短调用并检查是否完成），可避免此失败。
- rubric 未覆盖的优点：`room` 快照与投影列同 commit 写入，读取无竞态；README 说明投影失败时可用 `republish_room` 从权威记录重新投影。
- rubric 未覆盖的不足：`project=False` 开关可让新房间不选 Attribute Store，生产误用会使 SQL 缺行；`RegisterRoom` 不持锁（属于可接受选项）；`attribute-store.yaml` 未写 rowKey，依赖 `flow_id` 主键列。
- 客观检查：compile 通过，visualize 通过（9 个 `unused_resource` warning，因为 Attribute 经 `persist()` 间接写入）。

9/10
