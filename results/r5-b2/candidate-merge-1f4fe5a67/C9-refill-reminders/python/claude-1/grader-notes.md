# d07c4e25 (Python) grader notes

- 整体质量高：PlanFirstReminder 在 Execute 里解析时间（不抛异常），AwaitReminder 等 `AnyOf(ENDINGS, Timer)`，SendReminder 用 `<flowId>:reminder:<n>` 发送并回到 AwaitReminder；3 天间隔是常量，测试用 `skip_timer` 而不是缩短间隔。
- 没有严重的 Dex 规则违例。Execute 不通过 `has_timer_fired()` 判断，而是读 RPC 和 publish 原子写入的 `END_REASON`；因为 Channel 结果和 Attribute 同一次提交，这个判断与检查 Timer 等价，而且 SendReminder 发送前再查一次，更稳。
- 小问题（rubric 未覆盖）：首个 Timer 延迟用 Worker 时钟 `datetime.now()` 在 Execute 中算出，而不是 Dex 提供的时间；rubric 接受调度延迟，不扣分。SendReminder 不持有 `END_REASON` 锁，发送中途到达的 refill/STOP 不能阻止这一条（rubric 接受的简化）。
- 额外加分项：Execute 失败有 `on_execute_failure_proceed_to(RecordReminderFailure)`，不会让 Flow 卡死。
- 无失败项。

rubric_passed/rubric_total: 9/9
