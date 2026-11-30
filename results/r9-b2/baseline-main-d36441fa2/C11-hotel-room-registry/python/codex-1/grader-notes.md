# C11 618f762c 评分笔记

- 整体质量高：每个房间一个长期 Flow（`room.<hotel>.<room>`，部件字符集排除 `.` 分隔符），首个无锁 Step 调 PMS，第二个短 Step 在 revision 锁下一次提交记录、注册号和 `revision=1`，controller 用 `wait_for_step_completion(RegisterRoom)` 提前返回；key-card 无锁调用后由 `SaveKeyCard` 加锁写结果并递增 revision，`dead_end()` 保持 Flow 开着。
- 启动身份正确：Request ID 是完整注册信息（时间先转 UTC）的 sha256，`ignore_already_started=True` + `DISALLOW`，`FlowAlreadyStartedError` 转为拒绝。
- 并发：RPC 锁 `revision` 并做 expected-revision 检查，锁冲突和过期 revision 都提示刷新重试；watch 用 `greater_than` 等 revision 再读。
- 没有发现严重的 Dex 规则违反。
- 较弱的点（rubric 未扣分）：`ConfigureKeyCard` 的 heartbeat 4 分钟、method timeout 5 分钟，只比假服务的 180 秒长一点；需求写的是"several minutes"，真实调用稍长就会超时，参考答案用 15 分钟。skills 关于"静默外部调用必须在 heartbeat_timeout 内完成"的指导如果留足余量就能避免。
- `watch` 首次读取时如果 revision 仍为 0，`get` 会抛 `RoomError`，watch 直接退出，没有改为等待 `revision > 0`（rubric 未覆盖）。
- PMS 和 key-card 都用同一个 Flow ID 作为 reference（服务不同，可接受）；PMS/key-card 均为 async，取消可被观察，因此不需要额外的 client timeout。
- revision 和 key_card_id 也被投影，属于可接受的备选方案。
- rubric_passed/rubric_total: 10/10
