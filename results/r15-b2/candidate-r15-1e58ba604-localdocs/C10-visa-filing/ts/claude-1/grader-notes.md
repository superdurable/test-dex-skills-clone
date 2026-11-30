# 4e626d3e / C10-visa-filing 评分说明

- 整体：结构简洁正确。提交在 Execute 里幂等（reference `visa-<applicationNumber>`），5 次重试后走 `ExecuteFailure` 恢复 Step；轮询用 WaitFor Timer 形态，状态变化提交到 `check-status`；14 天由 Flow timeout + `handleTimeout` 处理（没写 `timeoutPolicy`，但 SDK 1.45.16 在 Flow 实现了 handler 时默认解析为 HANDLER）。调用的都是 provided services，服务日志里没有重复 apply，也没有一个业务键用了多个 reference。
- 最严重的 Dex 规则问题（第 4 项）：3 天期限是把 Timer 时长累加进 Step input（`elapsedSec`，`src/visa-flow.ts:125`），不含 Execute 耗时和重试 backoff，所以它限制的是轮次，不是从提交起算的实际时间；也没有独立的持久 3 天 deadline（如 `AnyOf(Timer(3d), check-finished Channel)` 的 watchdog Step）。
- 第 6 项失败：controller 的 SSE 每 1 秒重读一次 `getState`（`src/controller.ts:84-89`），属于固定间隔重读；应改用 `waitForAttributeMatch` 或带 resume token 的 `readStream`。
- rubric 没覆盖到的问题：`CheckSecurity` 的 Execute 用默认重试（不限次数，总时长 4 小时），状态查询连续失败 4 小时后 Step 失败且没有路由，run 会失败，业务上没有状态；`check overdue` 和通知 staff 写在轮询 Step 里，跟结果的提交是同一个 Step，所以不存在竞态，这点没问题。
- rubric 没覆盖到的优点：fetch 同时绑定了 `cancellationSignal` 和 30s 客户端超时；pickup RPC 在获批前会拒绝。
- 通知服务不收幂等键，恢复 Step 或 handler 重试时可能重复通知；README 已说明，参考答案也接受这一点。
- 客观检查：job.json 里 `visualize` 是 "error"，`visualizeFiles` 为空（工具没有产出结果，可能是 harness 的问题），score.json 按 fail 记。
- 对应的 skill 指引：timeout/deadline 指引（期限从业务起点用持久 Timer 计时，与轮询 Step 分开，不能用轮次或累计 Timer 时长代替）可以避免第 4 项失败；Responsive update 指引（controller 用 Attribute match 或 Stream long-poll 等变化，不要定时重读）可以避免第 6 项失败。
- 9/11
