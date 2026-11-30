# 3e65f52e / C11-hotel-room-registry 评分说明

- 整体质量高：每个房间一个长期 `HotelRoom` Flow，Flow ID `room-<hotel>.<room>` 通过字符白名单保证无歧义；注册 Step 不持锁调 PMS 并在同一次 commit 保存记录与 revision=1；key-card 调用不持锁，结果交给短的加锁 Step 写入，失败路由到 `RecordKeyCardFailure`，Flow 用 `deadEnd` 保持开放。
- 启动身份正确：requestId 为完整注册信息的 sha256，`ignoreAlreadyStarted` + `DISALLOW`，不同信息转为拒绝；controller 用 `waitForStepCompletion` 等注册 Step 完成后返回记录。
- 并发：`updateRoom` 持 `roomState` 锁并做 expectedRevision 检查，锁冲突和 revision 冲突都告诉用户重试；前台刷新用 revision + `waitForAttributeMatch(greaterThan)`，2 秒请求超时只是重新挂等待，不是固定间隔轮询。
- 最严重的 Dex 规则问题：无明显违规。
- 设计取舍（rubric 未覆盖）：整个房间存成一个 JSON Attribute `state` 再投影到 jsonb 列 + generated 列。符合 SQL type contract，但每次变更都整体覆盖，且所有字段共用一把锁；revision 同时存在 JSON 内和独立 Attribute 中，属于冗余。
- 小问题（不计分）：`jsonCodec<RoomState>()` 没有提供 `typeName`/`decode` 校验，skills `typescript.md` 建议对对象使用带 decode 校验的 `jsonCodec`。
- PMS Step 显式设 10 秒方法超时与 5 次重试，key-card Step 10 分钟超时/心跳超时与 1 小时重试预算，覆盖题目给出的时长。
- rubric 漏检点：没有检查 Attribute Store 中的 JSON 列映射能否真正写入（本解靠 generated 列从 jsonb 派生），也没有检查注册 Step 的 executeMethodTimeout 是否覆盖 PMS 的"几秒"响应（这里 10 秒刚好够）。
- 客观检查：compile pass，visualize pass（无诊断）。

rubric_passed/rubric_total: 10/10
