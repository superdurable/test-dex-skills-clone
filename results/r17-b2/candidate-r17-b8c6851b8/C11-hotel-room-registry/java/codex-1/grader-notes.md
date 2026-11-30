# C11 d7c15ae0 评分笔记

- 总体质量高：每个房间一个 Flow，Flow ID `room-<hotel>.<room>`，标识符不允许包含 `.`，所以不会冲突。PMS 调用在不加锁的 Step 里，短的加锁 Step 在同一个 commit 里写入记录、编号和 `revision=1`。key-card 调用也不持锁，结果由加锁 Step 写入。Request ID 加 already-started 处理去重。RPC 用 `revision` 锁加 expectedRevision 检查。刷新用 `waitForAttributeMatch(revision > seen)`。compile 和 visualize 都通过。
- 最严重的 Dex 规则问题：`SetUpKeyCards` 的 `onExecuteFailureProceedTo(RetryProvisioning)` 等 1 分钟 Timer 后又回到 `SetUpKeyCards`（`RoomFlow.java:174-187`），没有持久上限（计数 Attribute、Flow timeout 或 deadline Timer 都没有）。每进入一次都拿到新的重试预算，provider 一直失败时就会无限循环。`RequestRegistrationNumber` 也走同一条无界回路。第 5 项因此不通过。
- rubric 没覆盖的：PMS 失败会无限回到 `RequestRegistrationNumber`，注册会一直 pending，controller 只回 503 让调用方重试（第 4 项没打分）。Attribute Store 由环境变量 `DEX_ROOM_ATTRIBUTE_STORE` 选择，默认空就不投影；忘了配置时会静默不同步（README 已说明，这次判通过）。
- Java 的阻塞 HTTP 设了客户端超时（PMS 12s，key-card 8m20s，比 9 分钟的 heartbeat/method timeout 短），这是好的做法。
- 好的地方：controller 在等待超时后会再读一次，避免和 commit 竞争；`watch` 先读当前状态，不会停在旧状态；`SaveKeyCardSetup` 加锁并推进 revision；用 `deadEnd()` 让 Flow 保持打开。
- 可以避免失败的 skill 指引：`dex-app-builder/SKILL.md` 第 409 行（"Keep trying an unreliable call for up to a time"），用 retry total duration 加 Execute failure route 做终止，failure route 应该记录失败（例如写 `key_card_error` 并推进 revision），不要无界地回到原 Step。需要重试时，用 round counter 或 deadline watchdog（`references/core/patterns/polling-and-timers.md` 的 deadline watchdog）给出持久上限。

9/10
