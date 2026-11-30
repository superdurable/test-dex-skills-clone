# 388667a7 / C10-visa-filing 评分笔记

- 整体质量较好：Java 编译与 `dexcli visualize` 通过（仅 2 个 `start_input_unresolved` warning，`StartRequest` 定义在 `Dtos.java` 而不在 Flow 源文件里）。调用的是提供的 portal 和 notification 服务，没有自写 stand-in；submit 用稳定 reference `visa-<applicationNumber>`，services-summary 没有重复 apply。
- 状态可见性设计干净：每个观察到的状态都写入 `check-status`，同时递增 `status-revision`，controller 用 `waitForAttributeMatch(greaterThan)` 等变化，新打开的屏幕直接读 Attribute。
- 14 天超时：controller 只设了 `timeout`，没有显式设 `timeoutPolicy(HANDLER)`；SDK 1.45.2 的 `FlowTimeoutPolicy.DEFAULT` 在 Flow 覆写 `handleTimeout` 时会用 handler，所以第 8 项按等价机制判过。
- 最严重的 Dex 规则问题（第 4 项失败）：3 天 bound 是 `SubmitApplication` 用 `Instant.now()`（Worker 时钟）算出、存进 `check-deadline` Attribute 的截止时间，只在 `PollSecurityCheck` 一次 lookup 成功之后才检查（`VisaApplicationFlow.java:214-216`）。portal lookup 持续失败、Step 在 backoff 或排队时，"check overdue" 不会按时记录；默认重试 4 小时用完后 Flow 直接失败，没有业务状态。
- 遵循 skill `references/core/patterns/polling-and-timers.md:62`（Worker 时钟截止时间不能替代 watchdog；用 `AnyOf(Timer(3 days), check-finished Channel)` 的 watchdog Step，并和记录结果的 Step 共用锁）就能避免。
- rubric 没覆盖到的问题：`PollSecurityCheck` 用默认重试（4 小时总时长），portal 出现长时间故障时整个申请会以 Flow 失败结束，不会落到 `check overdue` 或 `expired`；参考答案给 polling Step 设了覆盖 3 天的重试总时长。
- rubric 没覆盖到的问题：记录 `check overdue` 之后 Flow 继续轮询，之后仍可能被 approved 并进入取件；提示没有说清这一点，不扣分，但 `application-status` 会从 `check overdue` 变回 `awaiting pickup slot`。
- 可以接受的点：`RecordSubmissionFailed`、`RecordCheckOverdue`、`handleTimeout` 重试时会再发一次 notification（服务不接受 key），和 Python 参考答案相同。`Services` 的 HttpClient 有 15s 请求超时，这对 Java 阻塞 I/O 是推荐做法。
- 测试用的 `VISA_LEGAL_LIMIT_SECONDS` / `VISA_CHECK_LIMIT_SECONDS` 环境变量覆盖会改变 Flow 行为常量，生产中如果误设风险较小，不扣分。

rubric_passed/rubric_total = 10/11
