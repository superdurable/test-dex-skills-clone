# 42d4af75 C10-visa-filing 评分笔记

- 整体：Java 实现结构清晰，调用了提供的 portal 和 notifications 服务（`PortalClient`），compile 和 visualize 通过（2 个 `start_input_unresolved` warning，因为 `ApplicationRequest` 在单独文件）。采用 WaitFor Timer 轮询形态，查询在 Execute，状态变化写入 `security-check-status` Attribute 和 Stream，14 天用 Flow timeout + HANDLER，handler 转到 `ExpireApplication` Step 并取消其余 Step，设计合理。
- 最严重的 Dex 规则问题（第 4 项失败）：3 天上限是在 `SubmitApplication` Execute 里用 Worker 时钟 `Instant.now()` 算出的截止时间，放进 `CheckInput` 传递，并且只在一次成功查询之后才比较（`VisaApplicationFlow.java:91`、`:164`）。这不是持久的 Dex Timer；portal 一直失败时 `RetryCheckSecurity` 循环永远走不到 `check overdue`。按 skill 的 deadline watchdog 规则（与轮询 Step 并行的 Step 等 `AnyOf(Timer(3 days), check-finished Channel)`，在共享锁下只在检查未结束时记 overdue）就能避免。
- rubric 未覆盖的问题：`CheckSecurity.waitFor` 用 `context.getFromStepExecutionId().startsWith("SubmitApplication")` 判断首次查询，依赖 execution ID 的格式，较脆弱。
- rubric 未覆盖的问题：SDK 1.45.2 的 `onExecuteFailureProceedTo` 文档写恢复 Step 收到 `null` 输入，而 `RecordSubmissionFailed` 直接用 `app.applicationNumber()`；services-log 显示 F1 的 notify_staff 实际成功，说明运行时传了输入，但代码依赖了与文档不一致的行为，有 NPE 风险。
- rubric 未覆盖的问题：RPC 锁的是 `pickup-slot` 而判断条件读的是 `status`；没有 3 天 watchdog，因此影响不大。Stream 混写了申请状态和检查状态，问题不大。
- 新打开的页面用 token `""` 调 `updates` 会从 Stream 开头重放旧消息（页面先读 Attribute，所以当前状态仍然正确）。
- 好的方面：withdraw 只在有 case number 时调用；状态查询有 10s client timeout；查询失败经 `RetryCheckSecurity` 回到轮询，不会因为重试预算结束检查；services-summary 没有重复 apply 或多 reference。
- 通知服务没有幂等键，恢复 Step 或 handler 重试时会重复发通知（与 python reference 一致，可接受）。

10/11
