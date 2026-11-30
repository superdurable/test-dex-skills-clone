# C10-visa-filing / 51dca4fd 评分备注

- 总体：结构清晰的 Java 解答。提交用 Execute + 5 次重试 + `onExecuteFailureProceedTo` 恢复；轮询用 WaitFor Timer 形态，每轮一次 lookup；Stream 和 `check-status` Attribute 只在变化时写；14 天 Flow timeout + handler，还配了 handler 失败路由。编译和 visualize 都通过（2 个 `start_input_unresolved` warning，因为 `ApplicationRequest` 不在 Flow 源文件里）。
- 最严重的 Dex 规则问题：3 天期限来自 Worker 时钟。`SubmitApplication` 用 `Instant.now()+3d` 算出期限，放进 `CheckProgress` 输入（`VisaApplicationFlow.java:150`）。只有轮询 Execute 成功跑完才会检查它，没有持久的 3 天 Timer 或 watchdog（第 4 项失败）。
- 第 2 项失败：Java 的阻塞调用 `lookupStatus` 不能感知取消，却没有自己的 client timeout，fake 接口也没留 timeout 参数（`ConsulatePortal.java:10`）。
- 其他小问题（不计分）：`waitFor` 里也用 `Instant.now()` 算 Timer 时长；进入 overdue 后继续轮询，之后的 approved 会覆盖 `CHECK_OVERDUE`，题目没有规定这一点；withdraw 调用没有带我方 reference，只靠接口注释保证幂等。
- rubric 没覆盖的优点：handler 失败后进 `CloseExpiredWithoutWithdrawal` 并通知 staff；RPC 会拒绝重复选择和批准前的选择。rubric 也没检查 `waitFor` 里用 Worker 时钟的问题。
- 能避免失败的 skill 指引：SKILL.md「Silent calls need a higher heartbeat timeout」里写了「a deadline for one wait uses a durable Timer Condition」，并要求不能感知取消的阻塞调用有自己的 timeout；`core/step.md` 要求用 Flow 开始时间而不是 wall clock；`core/patterns.md:374/419` 也要求阻塞调用带 timeout。

9/11
