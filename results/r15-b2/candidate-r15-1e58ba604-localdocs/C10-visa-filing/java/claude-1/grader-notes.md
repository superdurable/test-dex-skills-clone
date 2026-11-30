# f7f34bc7 / C10-visa-filing 评分说明

- 总体质量较好：Java 实现结构清晰，提交用基于 Flow ID 的 reference、5 次重试、`onExecuteFailureProceedTo` 恢复 Step；轮询采用 WaitFor Timer 形态，lookup 在 Execute 中；14 天 Flow timeout + `handleTimeout`（SDK 1.45.2 中 `DEFAULT` 在覆盖 handler 时解析为 `HANDLER`）；controller 用 `waitForAttributeMatch` 等 `revision` Attribute 变化。services-log 显示无重复 apply、无多 reference。
- 最严重的 Dex 规则问题（item 4 失败）：3 天检查期限由 `SubmitApplication.execute` 用 Worker 时钟 `System.currentTimeMillis()` 算出并放进 `CheckInput.deadlineEpochMs`（`VisaApplicationFlow.java:106`），只在下一次轮询回合后比较；没有持久的 3 天 Timer 或 watchdog，rubric 明确判为失败。
- 风险（rubric 未覆盖）：SDK 1.45.2 `StepOptions.onExecuteFailureProceedTo` 文档写明恢复 Step 收到 `null` input，但 `RecordSubmissionFailed` 用 `request.applicationNumber()`、`RecoverCheckLookup` 用 `input.deadlineEpochMs()`。本次 services-log 显示 B1 的 notify_staff 成功，说明实测拿到了原输入，但这依赖未文档化行为；若为 null，查询重试耗尽时会 NPE 导致 Flow 失败。应改用 `Void` input 并从 Attribute 读数据。
- WaitFor 中也用 `System.currentTimeMillis()` 计算 Timer 时长（`:142`），不影响正确性但同样基于 Worker 时钟。
- Java 阻塞 I/O 已设 HTTP client `timeout(20s)` 与 `connectTimeout(5s)`（`Services.java:25,72`），符合建议。
- `RecordSubmissionFailed`/`RecordCheckOverdue` 重放时会重复通知员工，可接受。`choosePickupSlot` RPC 在非 approved 时拒绝，合理。
- 可避免失败的 skill 指导：Deadline watchdog 模式（与轮询 Step 同时启动、WaitFor `AnyOf(Timer(3 days), check-finished Channel)`，并在共享 lock 下仅在检查未完成时记录 `check overdue`），以及"不要把 Worker 时钟算出的 deadline 放进输入作为时间上限"的规则。

10/11
