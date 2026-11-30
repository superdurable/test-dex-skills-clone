# eabaa82c / C11-hotel-room-registry 评分笔记

- 整体质量高：未加锁的 `RequestRegistrationNumber` 调 PMS（引用 `${flowId}:registration`），短 Step `SaveRegisteredRoom` 在 `room_state` 锁下保存记录和 revision，然后转到 `ProvisionRoomKeyCards`；controller 用 `waitForStepCompletion` 等保存 Step，准入用稳定 Flow ID + 完整详情 hash 的 Request ID + `DISALLOW`，`FlowAlreadyStartedError` 转为拒绝。compile 和 visualize 都通过。
- 并发：RPC 锁 `room_state`，并额外检查 `expectedRevision`；`RpcLockConflictError` 和过期版本都提示 "Refresh and try again"。刷新屏幕用 int64 `room_revision` + `waitForAttributeMatch(greaterThan)`，key-card 成功和失败 Step 都会递增 revision。
- 最严重的 Dex 规则问题：无硬性违规。主要风险是 `ProvisionRoomKeyCards` 的 heartbeat 和 method timeout 只有 300s，而需求只说 "several minutes"；fake 被人为限制在 <300000ms 来适配这个超时。若真实的健康调用超过 5 分钟，每次尝试都会被判失败，最后进入 `RecordKeyCardFailure`。按 skills 中 Step timeout 的指引，应给静默调用留出明显余量（参考答案用 15 分钟），或在等待期间发 heartbeat。
- 投影设计：把整个房间记录放在一个 JSON Attribute `room_state` 中，投影到 `room_states.room_state jsonb` 列（server SQL type contract 支持 JSON object -> JSONB）。满足"分析员用 SQL 查询"的需求，但分析员要用 jsonb 运算符查，不如按字段分列友好。rubric 第 2 条列的是逐字段 Attribute，没有明确说单个 JSON 列能否通过，我判为通过。
- rubric 没覆盖的好的地方：fake 服务和 Step 都传了 `cancellationSignal`；key-card 重试耗尽后有失败路由，Flow 保持打开；`waitForRoomChange` 防御了"读到的快照比匹配更旧"的情况；`SaveRegisteredRoom` 用 `executeDurability: "sync"`。
- rubric 没覆盖的不足：没有单独的 revision 锁，所有写都锁同一个 JSON Attribute，粒度粗，但这是正确的串行化；`RequestRegistrationNumber` 的 10s heartbeat 和 method timeout 对"几秒内返回"的 PMS 余量偏小，不过仍能覆盖健康调用。
- 未计分的备注：TypeScript 调用都能通过 `AbortSignal` 观察取消，不存在缺少客户端超时的问题。
- rubric_passed/rubric_total: 10/10
