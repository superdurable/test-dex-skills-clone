# C11 a2e04bd2 评分说明

- 整体质量较高：每个房间一个长期 `RoomFlow`，Flow ID 用 `sha256(JSON.stringify([hotel, room]))`，无歧义；PMS 调用在无锁的 `RequestRegistrationNumber` Execute 中，`SaveRegistration` 持锁一次提交写入 room 和 `revision`；key-card Step 的 heartbeat 505s、method 510s 覆盖 8 分钟调用，并传入 `cancellationSignal`，客户端超时 500s。
- 最严重的 Dex 规则问题：`SetupKeyCards`（以及 `RequestRegistrationNumber`）的 `executeFailure` 走到 `RetryProvisioning`，Timer 60s 后又 `goTo(SetupKeyCards)`，每轮重新获得 30 分钟重试预算，没有轮次计数、Flow timeout 或截止 Timer，失败会无限循环（item 5 不通过）。
- item 6 未用 Request ID，而是用 `DISALLOW` + 启动时写入的 `registration` 初始 Attribute，在 already-started 后从 Flow 读出比较；比较在 Dex 内部、启动是原子的，保证相同，判通过。但同一逻辑请求的重试不靠 Request ID 识别，与 skill 推荐的写法不同。
- item 2：投影 Attribute Store 由环境变量 `ROOM_ATTRIBUTE_STORE` 决定，未设置时静默不投影；README 有说明，判通过，但部署漏配会丢失投影且 Dex 不回填，rubric 没有覆盖这种"默认关闭"的风险。
- 房间字段放在一个 JSON Attribute `state` 中，用 JSONB 加生成列给分析师查询；文档支持 JSON object 到 JSONB，可接受。
- 额外好的地方：UpdateRoom 带 `expectedRevision` 检查，拒绝基于旧画面的修改；controller 区分 pending、stale、锁冲突，都返回"重试"。
- objective：compile pass；job.json 中 visualize 为 `error`（无 visualizeFiles 结果），记为 fail。
- 若遵循 skill 中 "Keep trying an unreliable call for up to a time"（retry total duration + failure route，failure route 要有持久的上限）以及 rubric 要求的轮次计数 Attribute，就能避免 item 5 的失败；简单做法是 failure route 记录错误并保持房间开放（参考答案的 `RecordKeyCardFailure`）。

9/10
