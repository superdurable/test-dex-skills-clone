# e143f97d (TypeScript) grader notes

- 整体质量高：ResolveFirstReminder 解析（不抛异常，用 Flow 开始时间做锚点），SendDueReminder 一个 Step 完成等待和发送并回环；`endedBy` 是唯一的结束记录，发送时持锁，RPC 被挡时 controller 有界重试。
- 没有严重的 Dex 规则违例。Execute 先查 `endedBy`，再显式 `hasTimerFired()`。
- 小问题（未扣分）：waitFor 用 `Date.now()` 算剩余时间（rubric 接受调度延迟）；AnyOf 里的 Timer 起了 ID `reminder-due`，但测试按 index 跳过，违背 core/timer.md「Leave Timers unnamed in Until, AnyOf」的习惯；发送 4 次失败后跳到下一个 slot，那条提醒不再补发（用新 reference，不会重复）。
- 解析用 Intl，时区名大小写不敏感，不评分。
- 无失败项。

rubric_passed/rubric_total: 9/9
