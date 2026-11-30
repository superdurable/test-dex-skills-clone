# C10-visa-filing / d5084a8c 评分说明

- 整体质量较好：编译和 `dexcli visualize` 都通过；提交用稳定 reference + 5 次重试 + `onExecuteFailureProceedTo` 恢复 Step；轮询用 WaitFor Timer 形态，WaitFor 只声明 Timer，lookup 在 Execute；每次状态变化都写进 `state` Attribute 并递增 `revision`，controller 用 `waitForAttributeMatch(revision > n)` 等变化；14 天 Flow timeout + HANDLER 策略，`handleTimeout` 记录 expired、撤回、通知旅客。
- 最严重的 Dex 规则问题（item 4）：3 天期限取自 Worker 时钟 `System.currentTimeMillis()`（`VisaApplicationFlow.java:209`），作为 `CheckPoll.deadlineMillis` 放在输入里，只在轮询 Execute 里比较（`:285`）。没有 deadline watchdog，也没有独立的持久期限。某一轮 lookup 一直重试时，过了 3 天也记不了 `check overdue`。
- 另外：`PollSecurityCheck` 没有 Execute failure route，门户持续查询失败、默认重试用完后，Flow 直接失败，没有业务状态（rubric 没有专门扣分）。
- 记录：`services.check` 是 Java 阻塞调用，没有 client timeout（推荐项，不计分）。各 Step 用 `Instant.now()` 判断 14 天后 `deadEnd`，这一步多余但无害。`handleTimeout` 在没有 case number 时也按 reference 撤回，fake 门户对此幂等，可以接受。
- rubric 没覆盖的优点：controller 的 `requestId` 和 `ignoreAlreadyStarted` 让启动幂等；RPC 拒绝重复或过期的 slot 选择。
- 能避免失败的 skill 指引：`core/patterns.md` Polling 一节写明 "Computing the next round's Timer from a stored deadline does not cover that retrying round. Use a deadline watchdog"。还应按 "Deadline watchdog" 用 `AnyOf(Timer(3 days), check-finished Channel)`，并让它和记录结果的 Step 共用一把锁。

rubric_passed/rubric_total: 10/11
