# C10-visa-filing / 4058bc40 评分说明

- 整体质量较好：Java 1.45.2，compile 和 visualize 都通过（只有 `start_input_unresolved` 警告，因为 `ApplicationRequest` 不在 Flow 源文件里）。调用的是提供的 HTTP 服务，没有 fake。submit 用稳定 reference、5 次重试和 `onExecuteFailureProceedTo`；polling 用 WaitFor Timer 形状，Execute 里每轮只查一次；14 天用 Flow timeout 加 HANDLER policy；controller 用 `revision` Attribute 加 `waitForAttributeMatch` 推送实时状态。services log 证明 submission failed、refused、expired 三条路径都实际跑过。
- 最严重的 Dex 规则问题（item 4）：3 天期限不是独立的持久 deadline。`check-deadline-epoch-ms` 是 Execute 里用 Worker 时钟 `Instant.now()` 算出来的（VisaApplicationFlow.java:117）。`check overdue` 只在 `CheckSecurity.execute` 查询成功之后才判断（:195-200）。如果第 3 天前后 portal 一直失败，流程会经 `ResumeCheckAfterLookupFailure` 一直循环，永远记不了 overdue，也不会通知 staff。按 skill 的 "Deadline watchdog"（polling-and-timers.md#deadline-watchdog：「watchdog 独立于重试中的方法发起截止动作」）去做，比如在 submit 后用 `AnyOf(Timer(3d), check-finished Channel)` 起一个 watchdog Step，就能避免这个问题。
- 次要问题：`handleTimeout` 在 `status == SUBMITTING` 时会用空的 documents 重新调用 `submit` 来找回 case number（:261-268）。这个状态只在 Execute 里暂存，从不会提交，所以这段是死代码。即使走到，也是在超时 handler 里对外部系统做新的变更，设计上不合适。`RecordSubmissionFailed` 用的是 `forceComplete` 而不是 `forceFail`，可以接受。
- 次要问题：Step 里用 `Instant.now()` 算 WaitFor 的 Timer 长度（:171）。这符合 skill「需要和时钟比较的 deadline 存进 Attribute」的说法，但 deadline 的起点是 Worker 时钟，不是 Server 时间戳。
- 时间上限：HTTP 调用设了 15s `timeout` 和 5s connect timeout（ConsulateServices.java:24-26），在 60s method timeout 之内。Java 的阻塞 I/O 不响应取消，这里有 client timeout，符合推荐做法。
- 通知服务没有幂等 key，recovery Step 和 timeout handler 重复执行时会重发通知。这和 Python reference 一致，不扣分。
- rubric 没覆盖到的：好的方面是 RPC 只在 approved 状态下才接受 pickup slot，start 用了 `requestId` 和 `ignoreAlreadyStarted`。不好的方面是 RPC 没有用和完成 Step 共享的锁，并发两次选择时第二条消息会留在 Channel 里（影响不大）。另外 rubric 没有专门检查「portal 长时间故障时 overdue 还能不能触发」，这里只在 item 4 里扣了分。

rubric_passed/rubric_total: 10/11
