# 20d795bb / C10-visa-filing 评分说明

- 总体质量较好：选了 WaitFor Timer 形态的 Polling（Timer 在 WaitFor，单次 `checkStatus` 在 Execute，传 `cancellationSignal`），3 天 watchdog 与轮询 Step 由 `goToMany` 同时启动并共用 `status` 锁，14 天 Flow timeout 用 handler policy，提交用固定 reference + 5 次重试 + `ExecuteFailure` 路由，全部调用的是提供的服务，没有自写替身；日志里 `applied_more_than_once` 为空。
- 最严重的 Dex 规则问题：`PollSecurityCheck` 的 Execute 锁 `status.lock()`（`src/visa-application-flow.ts:114`），RPC `choosePickupSlot` 也拿这把锁（:255），而 Execute 在锁内调用门户 `checkStatus`（:124）；`WatchCheckDeadline` 也在锁内调 `notifyStaff`（:157）。visualize 已报两条 `locked_method_external_call`。实际影响小（RPC 只在 approved 后才有意义，且 controller 对 `RpcLockConflictError` 重试 10 次），但违反规则，第 10 项不通过。
- rubric 没覆盖的问题：`withCancelingSiblingSteps(goTo(AwaitPickupSlot), WatchCheckDeadline)`（:131）在第二轮以后的轮询里不起作用，因为后续轮次的 `PollSecurityCheck` 不是 watchdog 的 sibling（SDK `join.d.ts` 说明 sibling 取消不到多 Step 分支的后续 Step）；watchdog 靠 `finished()` 检查兜底 `deadEnd`，所以结果仍正确，只是 3 天时会短暂再拿一次锁。
- `PollSecurityCheck` 用默认重试总时长 4 小时且没有 `ExecuteFailure` 路由：门户故障超过 4 小时，Flow 会直接失败，而不是走到 `check overdue`。rubric 未打分。
- controller `watch()` 的 `catch {}` 吞掉所有错误（`controller.ts:95`），不只是 long-poll 超时；SSE 循环在异常情况下可能空转。`RecordSubmissionFailed` 和 timeout handler 重复执行时会再次发通知（服务没有幂等键，参考答案同样接受）。
- `SubmitApplication` 在没有查询的情况下就把 `check-status` 写成 `received`（:77），符合门户时间线，但不是观测值。
- `package.json` 依赖用 caret 范围（`^1.45.16`、`typescript ^7.0.2`），没有精确固定版本；不影响评分。
- 可避免失败的 skill 指引：`dex-app-builder/references/core/step.md` 第 139 行“under a lock that an RPC takes, usually make no external call”，以及 `SKILL.md` 的 Locks 一节（锁贯穿外部调用和重试退避，RPC 会立即 lock conflict）。按指引应让轮询 Step 不加锁，只在一个短的提交 Step（或在 watchdog 中仅用 Steps 共享的锁）里提交状态，正如参考答案的 `RecordCheckStatus`。

rubric_passed/rubric_total: 10/11
