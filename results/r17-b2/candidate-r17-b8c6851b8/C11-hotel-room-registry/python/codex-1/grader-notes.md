# C11 dbc89c82 评分说明

- 整体质量较高：PMS 调用放在不加锁的 `RegisterRoom`，短的 `SaveRegistration` 在 `ROOM` 锁下一次提交 `room` 和 `room_revision=1`；controller 用 `wait_for_attribute_match(room_revision > 0)` 提前返回；Flow ID 用 sha256 编码，没有分隔符歧义；Request ID + `DISALLOW` + `ignore_already_started` 处理重复注册；RPC 有 `lock_wait` 和 expected-revision 检查；key-card 结果由单独的加锁 Step 写入并递增 revision，`dead_end()` 让 Flow 保持打开。
- services 日志显示每个房间的 PMS 和 key-card 各只 applied 一次，reference 稳定（`pms:<flow_id>`、`key-cards:<flow_id>`）；`.verification` 中 PostgreSQL Attribute Store 同步正常。
- 最严重的 Dex 规则问题（item 5 失败）：`SetupKeyCards` 的 `on_execute_failure_proceed_to(RetrySetup)` 在 1 分钟 Timer 后重新进入 `SetupKeyCards`，没有轮次计数、Flow timeout 或截止 Timer，重试预算会被无限次重置。`RegisterRoom` 也有同样的无限循环（rubric 没打分）。
- 遵循 skills 中关于失败路由的指导（失败路由重新进入 Step 时要有持久的上限，例如 Attribute 或 Step input 中的轮次计数，或 deadline Timer）就能避免。
- rubric 没覆盖的点（好）：provider 调用用 `asyncio.timeout` 设置了客户端超时（PMS 15s、key-card 500s，覆盖 8 分钟），并在 async handler 中可被取消；RPC 的 transient 错误会提示用同一个 request ID 重试。
- rubric 没覆盖的点（差）：把整个房间放进一个 JSON Attribute 并投影到一个 `jsonb` 列，analyst 需要靠 generated columns 或 JSON 运算查询，notes 和 last_cleaned 没有独立列；`watch` 第一次读取时如果注册还未保存会抛出 `RoomConflict` 直接退出，而不是等待；重复注册在 `FlowAlreadyStartedError` 后通过比较 `registration_request` Attribute 来拒绝，比直接把错误转成拒绝多一次读取。
- 9/10
