# 870f0df0 / C10-visa-filing 评分笔记

- 总体质量高：用 WaitFor Timer 形状轮询（Timer 在 WaitFor，单次 lookup 在 Execute，提交 Step `RecordSecurityCheck` 对比已提交状态后回到轮询），重试耗尽经 `ResumePolling` 继续，不会提前结束；编译和 `dexcli visualize` 均通过，调用的都是提供的服务，没有自写 stand-in。
- 3 天期限用独立 Step `FlagOverdueCheck` 的持久 Timer（到 `check-deadline` Attribute 的剩余时长），与 `RecordSecurityCheck` 共享 `application-state` 锁并按 phase 判断，获批或拒绝时用 `withCancelingSteps` 取消；机制与参考的 `AnyOf(Timer, Channel)` 不同，但保证相同。
- 14 天 Flow timeout + HANDLER 策略，handler 记录 `expired`、取消业务 Step、无 case number 时跳过撤回、通知旅客；`gracefulComplete` 等待 `WithdrawCase` 结束。
- 最严重的 Dex 规则问题：无硬伤。较明显的气味是 `SubmitApplication` 持有 `application-state` 锁跨外部提交调用及其 5 次重试的 backoff（锁在重试 backoff 中保持）；因 controller 只在 `AWAITING_PICKUP` 才调 RPC，不会出现被拒的 RPC 调用方，所以 item 10 判过。
- 3 天截止时间点来自 Worker 时钟（Submit Execute 中 `Instant.now()`），存在 Attribute 而非 input，且由持久 Timer 触发，判过；`RecordSecurityCheck` 另用 Worker 时钟的 `observedAtMillis` 兜底，跨 Worker 时钟偏差只会让 overdue 略早或略晚。
- 业务解读与参考不同：`check overdue` 后继续轮询，之后的 approved 仍可进入取件（README 写明）；参考是 ForceFail。prompt 未规定 overdue 是否终止，rubric 未覆盖这一点。
- Java 阻塞 HTTP 调用无法响应取消，但有 client timeout（connect 3 s、request 8 s），在 15 s 方法超时内，符合推荐做法。
- 通知服务没有去重 key，重试可能重复通知；README 已说明，rubric 接受。
- 各 Step 里 `pastApplicationDeadline` 用 Worker 时钟与 `getFlowStartedAt` 比较后 DeadEnd，属于多余防御，依赖 handler 兜底，没有造成错误。
- rubric 漏掉的点：没有评 overdue 之后的业务走向，也没有评 Step 锁跨外部调用但当时无 RPC 竞争的情况（本解在此只是气味，不扣分）。
- 若遵循 skill 中 "Both servers keep a method's Attribute locks through retry backoff" 及锁只包住短提交 Step 的指导，`SubmitApplication` 可去掉锁，改由后续短 Step 提交 case number。

11/11
