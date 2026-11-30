# C10-visa-filing / f14d8ead 评分笔记

- 总体质量：较高。一个 `VisaApplicationFlow` 涵盖提交（5 次 retry + `ExecuteFailure` 路由）、WaitFor Timer 轮询、拒签结束、取件 RPC + Channel、14 天 Flow timeout + handler（记录 expired 后转到无锁 Step 撤案和通知）。compile 和 visualize 都通过，各种通知用稳定 key，可以安全重复。
- 最严重的 Dex 规则问题：3 天期限在 `SubmitApplication` 里用 Worker 时钟 `Instant.now()` 算出（`VisaApplicationFlow.java:189`），放进 `Poll` 输入带着走，每轮 `waitFor` 再用 `System.currentTimeMillis()` 重算 `check-deadline` Timer（:262-264）。这是 rubric 点名的 fail（Worker 时钟 deadline 放在输入里，每次重新进入都重建）。第 4 项 fail。
- 第 2 项 fail：Java 的阻塞调用拿不到取消信号，但假的 `lookup`（`FixedServices.java:17`）没有保留真实客户端应有的 timeout 参数；submit 和 withdraw 也一样。
- 实时状态没有用 Stream，而是把完整的 `timeline` 历史存在 Attribute 里，加上 `revision` 水位，`waitForAttributeMatch` + `Last-Event-ID` 做 SSE 续读。每次变化都提交、断线后能补发，保证不弱于 Stream，所以第 6、9 项按等价机制判为 pass。
- rubric 没覆盖到的地方：check overdue 之后继续轮询，以后仍可能批准或拒签（这是业务上的取舍，提示没要求结束）。`timeline` 每次变化都整体重写，好在状态有限所以有上界。RPC 只锁 `revision`、却写 `timeline`，正确性靠"轮询结束才开放取件"这个时序；Step 锁 `timeline`、RPC 锁 `revision`，不是同一把锁，和 skill 里 Attribute-match 模式要求的"Step 和 RPC 用同一把锁、在同一次调用里递增 revision"不一致。
- 按哪条 skill 指导做就能避免：第 4 项看 `timer.md` 和 `patterns.md` 的 Polling 部分。期限要用 Timer Condition 或 watchdog Step（`AnyOf(Timer(3d), check-finished Channel)`）在提交时只建一次，不用 Worker 时钟。`step.md` 也说要用 Flow 的开始时间而不是 wall clock。第 2 项看 Polling 部分的调用时间上限：阻塞调用要有自己的客户端 timeout，假实现也要保留这个参数。
- 9/11
