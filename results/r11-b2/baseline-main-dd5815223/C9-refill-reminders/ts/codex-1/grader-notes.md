# C9-refill-reminders / 70240487 评分说明

- 总体质量较高：一个 fill 一个 Flow；首次 Timer 由 Temporal 按给定时区解析出的绝对时刻计算，之后每 72h 一次，每次提醒是一次 Step 执行再 goTo 回自身；SMS reference 由 Flow ID、flowStartedAt 和序号派生，重试稳定；sent count、结束原因、unreadable 标志都是 Attribute，controller 通过 Client 读取。编译和 visualize 均通过。
- 最严重的 Dex 规则违规：`SendRefillReminder` 的 Execute 持有 `endedBy` 锁（`refill-reminders.ts:93`），而 `endReminders` RPC 也取这个锁（`refill-reminders.ts:153`），却在该 Execute 里调用外部 SMS gateway（`refill-reminders.ts:118`），且有最多 5 次 / 12s 的重试。期间 refill 或 STOP 会收到 lock conflict；作者用 controller 15s 重试循环（`controller.ts:82`）兜底，这正是 rubric 第 2 条明确的 fail 情形，visualize 也报了 `locked_method_external_call` 警告。
- 如果遵守 SKILL.md "No external call under a lock that an RPC takes"（以及 `core/step.md`、`core/self-check.md` 对应条目）：在加锁 Step 中只检查 endedBy 并提交"要发送"的决定，下一个不加锁的 Step 再调用 SMS，就能通过第 2 条。
- rubric 未覆盖的问题：`executeRetry` 被限制为 5 次 / 12s 且没有失败处理（`refill-reminders.ts:95`），gateway 持续不可用超过 12s 时 Execute 失败，可能导致 Flow 失败、提醒永久停止，与"可持续数月"的需求冲突；这个上限是为了缩短锁占用时间而设，是锁设计错误的连带后果。
- rubric 未覆盖的优点：第二次及以后的到期时间以 gateway 接受时间加 72h 计算，Timer 时长向上取整到秒，避免提前发送；无法解析、不存在或有歧义的本地时间都按 unreadable 处理并立即发送；单 Channel 加 Attribute 记录原因（rubric 允许的替代方案），RPC 幂等返回首个原因。
- 次要：在 WaitFor 中用 `Date.now()` 计算 Timer 剩余时长，skills 允许"读取时间计算 schedule"，不扣分。

rubric_passed/rubric_total: 8/9
