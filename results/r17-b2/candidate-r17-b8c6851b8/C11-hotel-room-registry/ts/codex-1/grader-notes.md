# C11 6f5f24d5 评分笔记

- 总体质量高：每个房间一个长期 `RoomFlow`，Flow ID 用 sha256(JSON 数组) 编码，不会让两个房间撞在一起；PMS 调用在不加锁的 Step 里，`SaveRegistration` 在 revision 锁下保存记录并在同一个 commit 里把 `revision` 设成 1；key-card 调用不加锁，结果由加锁的短 Step 写入；revision 水位配合 `waitForAttributeMatch` 正确；投影在本地 PostgreSQL 实测过（`.verify/projected-final.json`）。
- 最严重的 Dex 规则问题：`SetUpKeyCards` 的 `executeFailure` 走到 `RetryKeyCards`（60 s Timer），再 `goTo(SetUpKeyCards)`，没有轮次计数、Flow timeout 或截止 Timer。每次执行都拿到新的重试预算，所以 key-card 一直失败时会无限循环（item 5 不通过）。
- 同类问题 rubric 没扣分：`RequestRegistrationNumber` -> `RetryRegistrationNumber` -> `RequestRegistrationNumber` 也是没有持久上限的循环；PMS 一直不可用时，Flow 永远重试，注册请求只能反复拿到 503。
- rubric 没覆盖的优点：去重没用 Request ID，而是在 AlreadyStarted 分支里读启动时写入的初始 Attribute `registration_request` 做比较，符合 skill「读 starter 存下的初始 Attribute 来核对请求身份」的规则；`state` 用 `writesRequireAttributeLock(roomRevision)` 强制写入必须持锁；key-card 客户端设了 9 分钟超时并传入 `AbortSignal`。
- rubric 没覆盖的缺点：只有设置了 `DEX_ROOM_ATTRIBUTE_STORE` 才选 Attribute Store，不设时新房间不会投影（README 写了，但默认没有投影）；所有房间字段放在一个 JSON Attribute `state` 里，SQL 列靠 PostgreSQL generated column 拆出来，能用，但和 Dex 按 Attribute 投影的习惯写法不一样。
- 客观检查：compile 通过。harness 的 visualize 结果是 error，原因是 workspace 里没有 `node_modules`（`typescript_analyzer_failed`），不是方案本身的问题，所以记为 skipped；方案自带的 `.verify/definitions/room-flow.json` 显示 `valid: true`，没有 diagnostics。
- 服务日志：两次验证运行里，每个房间的 PMS 和 key-card 各调用 1 次，reference 稳定，没有重复生效。
- 怎样避免 item 5 的失败：skill 没有一条直接写明「failure route 重新进入同一个 Step 必须有持久上限」的规则。最接近的是 `SKILL.md` 里关于重试预算的说明（每次执行都重新计算）、`polling-and-timers.md` 的 deadline watchdog，以及 Handler-policy Flow timeout。照着做的话，可以在 Attribute 或 Step input 里记轮次，或加截止 Timer；也可以让重试用完后走到一个记录失败的 Step（`testing.md` 里的 recovery Step），房间保持打开，不再重试。建议 skill 把这条明确写出来。

rubric_passed/rubric_total: 9/10
