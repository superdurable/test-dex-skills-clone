# e57325a9 (TypeScript) grader notes

- 整体质量良好、精简：ScheduleFirstReminder -> AwaitReminder <-> SendReminder；状态集中在一个 `reminder-state` Attribute，发送 Step 与两个 RPC 共用它的锁。
- 没有严重的 Dex 规则违例。AwaitReminder 的 Execute 显式检查 `hasTimerFired()`，否则结束；结束原因由 RPC 写入 `endedBy`。
- 小问题（rubric 未评）：SendReminder 重试 5 次后没有失败路由，Flow 会失败；歧义和不存在的本地时间都判为 unreadable 并立即发送；首个延迟用 Worker 时钟 `Date.now()`（rubric 接受调度延迟）；引入了 `@js-temporal/polyfill` 依赖。
- 无失败项。

rubric_passed/rubric_total: 9/9
