# 0f3fd6bd / C11-hotel-room-registry 评分说明

- 总体质量较高：每个房间一个长期 Flow，Flow ID 用 `~` 分隔且分段字符集排除 `~`，无歧义；PMS 调用放在不加锁的 `RequestRegistrationNumber`，由加 `roomState` 锁的短 Step `SaveRoomRegistration` 在同一 commit 写入记录和 `revision=1`；controller 用 `waitForAttributeMatch(revision > 0)` 提前返回，`requestId` + `DISALLOW` + `ignoreAlreadyStarted` 处理重复注册，锁冲突和 stale revision 都返回 try_again。compile 和 visualize 均通过。
- 最严重的 Dex 规则问题（item 5 失败）：key-card 建立被拆成"立即返回的 start 调用 + `Timer.byDuration(delayMs)` 等待 + 记录 start 回执"（`src/room-flow.ts:85-118`，README 也写明 "A durable Timer models the setup delay"）。skills `step.md` 明确要求外部服务的替身保留真实调用的 heartbeat timeout，"never modeled as a Timer"；这样写既没有轮询就绪状态，也没有为真实的数分钟静默调用提高 heartbeat timeout，换成真实服务后结果和时长都不可靠。
- rubric 未覆盖的点（偏弱）：所有房间字段放在一个 JSON Attribute `state` 里，投影到 jsonb 列，分析人员需要用 `->>` 取字段，类型约束弱于逐字段 typed column；item 2 按业务需求判定通过。
- rubric 未覆盖的点（较好）：`updateRoom` 在锁内额外校验 `expectedRevision`，可拒绝基于旧屏幕的修改；`watchRoom` 先读再按 revision 水位等待，超时和 UNAVAILABLE 都有处理；`RecordKeyCardSetup` 读取最新 state 再合并结果，不覆盖期间的前台修改。
- 若遵循 skills `step.md`（Heartbeats and checkpoints："A stand-in for an external service keeps the real call's heartbeat timeout and is never modeled as a Timer"）以及 `patterns.md` 的 Polling 两种形状，item 5 可避免：让 key-card Step 在 Execute 中调用替身并设置长于静默调用的 heartbeat timeout，或用 WaitFor Timer + 每轮在 Execute 中查询一次的轮询形状。
- 9/10
