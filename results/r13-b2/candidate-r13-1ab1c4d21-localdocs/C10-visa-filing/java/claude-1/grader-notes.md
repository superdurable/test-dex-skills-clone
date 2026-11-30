# 8871d358 / C10-visa-filing 评分笔记

- 总体质量较好：Java 1.45.2，compile 和 visualize 都通过；提交用 Flow ID 作 reference，5 次重试后经 `ExecuteFailure` 路由到 `SubmissionFailed`；轮询用 WaitFor Timer 形态，在 Execute 中只调一次 lookup；14 天用 Flow timeout + handler；控制器用 `waitForAttributeMatch` 等 `status-revision` 变化。
- 最严重的 Dex 规则问题（item 4）：3 天期限没有独立的 durable 机制。`checkDeadline` 在 `SubmitApplication.execute` 中由 Worker 时钟 `Instant.now()` 算出（`VisaApplicationFlow.java:112`），每轮按剩余时间截短 Timer（`:166-171`），只有循环走到 `:189-191` 或 `ResumeChecking` 时才判 overdue。这正是 skill `references/core/patterns/polling-and-timers.md:47` 说的「从存储的期限计算下一轮 Timer 覆盖不了正在重试的一轮」，应当用 "Deadline watchdog"（`AnyOf(Timer(3d), check-finished Channel)` 加共享锁）。好在重试轮很短（3 次 × 30s 后转 `ResumeChecking`），实际超时约几分钟加排队时间。
- 服务调用有客户端超时：connect 5s、request 15s（`Services.java:24,67,73`），对 Java 阻塞 I/O 是合理的补充。
- `CheckSecurity.waitFor` 用 `Instant.now()` 计算 Timer 时长，依赖 Worker 时钟（不计分，仅记录）。
- 通知服务没有去重 key，`SubmissionFailed`、`CheckOverdue` 和 timeout handler 重复执行时可能重发通知；README 已说明 at-least-once，与 Python 参考答案一致。
- rubric 未覆盖：RPC `choosePickupSlot` 读取 `stage` 时没有持有 `status-revision` 锁，只锁 `pickup-slot-requested`，与 timeout handler 写 `expired` 之间理论上有竞态（Flow 已在关闭，影响很小）。
- rubric 未覆盖（正面）：`status-revision` 单调递增，watcher 可以按 revision 恢复；控制器同时提供 long poll 和 SSE。
- `start_input_unresolved` 警告是因为 `VisaApplication` 没有嵌套在 Flow 文件里，属于外观问题。
- services log：submit refused 5 次、applied 5 次，没有业务 key 被应用多次，也没有一个 key 用多个 reference。
- 如果遵循 skill 中 Polling 一节的 "Deadline watchdog" 指引（以及 SKILL.md 中「Work must happen at a deadline that spans retrying work」那一行），item 4 就能通过。

10/11
