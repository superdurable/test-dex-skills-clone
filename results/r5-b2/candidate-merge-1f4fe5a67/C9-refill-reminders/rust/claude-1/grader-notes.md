# bd0a21ca (Rust) grader notes

- 整体质量高：PlanFirstReminder -> AwaitReminderDue <-> SendReminder，结束走 EndReminders；解析函数返回 `Unreadable` 而不是报错，并有单元测试覆盖冬令时、夏令时缺口和重叠。
- 没有严重的 Dex 规则违例。和 d07c4e25 一样，Execute 读的是 RPC 与 publish 原子写入的 `ENDING`，而不是 `has_timer_fired()`；判断等价。SendReminder 持有 `ENDING` 锁，发送中途的 refill/STOP 也会被挡住，超出 rubric 要求。
- 小问题（未扣分）：首个延迟用 Worker 时钟 `Utc::now()` 在 Execute 中计算；WaitFor 里写 `NEXT_REMINDER_AT` Attribute，可读性信息，不影响正确性；SMS sender 用进程级 `RwLock` 静态变量注入，偏离构造注入习惯。
- 只有一个 RPC `EndReminders(reason)`，controller 拆成 refill/stop；按「一个 Channel 带结束原因」的可接受替代处理。
- 无失败项。

rubric_passed/rubric_total: 9/9
