# d4403bf4 / C10-visa-filing 评分笔记

- 整体质量较高：编译和 `dexcli visualize` 都通过；提交走 Execute + 5 次重试 + `onExecuteFailureProceedTo` 恢复 Step；轮询用 WaitFor Timer 形态，查询在 Execute、状态变化由带 `state` 锁的短 Step 提交；14 天用 Flow timeout + `handleTimeout`（DEFAULT 策略解析为 HANDLER），取消所有在跑的 Step 后撤回并通知旅客。
- 最严重的 Dex 规则问题（item 4 失败）：3 天看门狗 `WatchCheckDeadline.waitFor` 用 Worker 时钟算剩余时间（`submittedAtMillis + 3d - Instant.now()`，`submittedAtMillis` 来自 `SubmitApplication` 的 `Instant.now()` 并放在 input 里）；`RecordCheckStatus` 还有第二条按 `observedAtMillis` 判 overdue 的路径。应直接用 `Timer.byDuration(3 days)`。看门狗本身是一次性启动的持久 Timer，加锁和 phase 检查也正确，所以实际偏差只是时钟漂移，但 rubric 明确把 Worker 时钟 deadline 列为 fail。
- 对应 skill：core/patterns.md「Polling with WaitFor Timer」中 "Never compute the remaining time from a stored timestamp and the clock" 和 Deadline watchdog 骨架 `WatchDeadline.waitFor -> until(Timer(deadline))`。
- 实时状态没用 Stream，而是 revision 水位 Attribute + `changes` AttributeMap 按 revision 保存每次变化，控制器用 `waitForAttributeMatch(revision > cursor)` 长轮询并按游标逐条读取。这是 skills 列出的 Attribute match 响应式更新模式，且每次变化都持久保存、不会丢，保证强于 Stream，所以 item 6 判通过；rubric 只按 Stream 设计，没覆盖这种做法。
- 轮询间隔 1 分钟、最长可跑到 14 天（overdue 后不停止轮询），Timer 形态每轮两次 Step 执行，最多约 4 万次执行进入历史；skills 建议 Timer 形态用于长间隔，这里间隔偏短，rubric 未计分。
- 状态查询是 Java 阻塞调用，没有单独的客户端超时（fake 服务），仅靠默认 Execute method timeout；按 rubric 只记录不扣分。
- 其他小问题：`SubmitApplication` 设了 `heartbeatTimeout(15s)` 但从不 heartbeat（与 method timeout 相同，无害）；多处 `pastLegalDeadline` 用 Worker 时钟对比 `getFlowStartedAt`，只是防御性检查。
- 优点（rubric 未覆盖）：撤回在没有 case number 时按提交 reference 撤回，覆盖提交成功但未记录的窗口；RPC 校验旅客身份并幂等处理重复选槽；timeout handler 与 Step 共享 `state` 锁。

rubric_passed/rubric_total: 10/11
