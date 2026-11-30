# 3d16cd04 / C11-hotel-room-registry 评分笔记

- 整体质量高：一房一 Flow（`room.<hotel>.<room>`，标识只允许 `[A-Za-z0-9_-]`，与分隔符 `.` 不冲突），注册走 `RequestRegistrationNumber`（无锁调 PMS）→ `SaveRegisteredRoom`（加锁保存快照和 revision）→ `SetUpKeyCards`（锁外长调用）→ `SaveKeyCards`（加锁合并结果），与 reference 结构一致。
- 注册：controller 以完整注册信息的 sha256 作 Request ID、`IdReusePolicy.DISALLOW` + `ignoreAlreadyStarted`，`FlowAlreadyStartedError` 转成 conflict；随后 `waitForAttributeMatch(revision > 0)`，revision 与记录同一 commit 写入，满足早返回要求。
- 钥匙卡 Step：`heartbeatTimeoutMs` 330s 大于静默调用 180s（环境变量上限 300s），method timeout 360s，传入 `context.cancellationSignal`；重试耗尽转到 `RecordKeyCardFailure` 记录失败并保持房间可编辑（超出要求）。
- 并发与刷新：所有写入都持 `roomState` 锁并在同一 commit 中递增 `roomRevision`；`updateRoom` 另有 `expectedRevision` 检查；`RpcLockConflictError` 映射为 retry；watch 用 `AttributeMatch.greaterThan` 后读取快照。
- 最严重的 Dex 规则问题：无。
- rubric 未覆盖之处（好）：投影采用单个 JSON 快照 Attribute 同步到 `room_states.state jsonb`，用 generated column 拆出各字段，保证一行内字段一致；`.local/verify.log` 证明投影在 revision 4 与 Flow 一致。rubric 第 2 项按逐字段 Attribute 写法表述，此处按等价机制判定通过。
- rubric 未覆盖之处（可商榷）：快照里的 `revision` 与独立 `roomRevision` Attribute 重复存储，依赖每处写入同时更新两者；目前所有写入点都通过同一锁和同一 commit 保持一致，未扣分。
- 无失败项，因此没有需要引用的 skill 指引；成功之处符合 skills `error-handling.md`（start 重试附着规则）和 `patterns.md`（Entity store、Attribute match responsive update）。

rubric_passed/rubric_total: 10/10
