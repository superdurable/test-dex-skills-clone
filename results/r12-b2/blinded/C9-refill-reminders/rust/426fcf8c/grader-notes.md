# 426fcf8c / C9-refill-reminders 评分笔记

- 整体质量高：Rust 单 Flow `RefillReminderFlow`，compile 和 `dexcli visualize` 均通过；结构为 `StartSchedule -> AwaitReminderDue -> SendReminder`，失败恢复 `RecordUnconfirmed`。
- 停止语义采用 rubric 的设计 (2)：`EndReminders` RPC 与 `AwaitReminderDue` 的 Execute 共享 `ENDED_BY` lock，Execute 内无外部调用，SMS 调用放在下一个不加锁的 `SendReminder`，符合 "No external call under a lock that an RPC takes"。
- 等待是 `AnyOf(Timer, STOP_SIGNAL.for_one())`，Execute 先查 `ENDED_BY`，再显式 `has_any_timer_fired()`，没有用"无 Channel 结果"推断 Timer。
- 幂等：SMS reference = Flow ID + occurrence（来自 Step input），重试稳定；controller 按 Start first 规则用 `IdReusePolicy::Disallow` + 全请求 Request ID + `ignore_already_started`。
- 未发现 Dex 规则违规。WaitFor 用墙钟计算剩余时长，属于 skill "Reading the time to ... compute a schedule is fine"，且按绝对 due 计算，重算结果一致。
- rubric 未覆盖（偏负面）：`MAX_LEAD_MS` 把超过 366 天的可读时间当作 unreadable 并立即发送，是需求之外的自定假设（README 有说明）；DST 跳过的不存在时刻也算 unreadable，合理但属自定。
- rubric 未覆盖（偏正面）：发送重试耗尽后进入 `RecordUnconfirmed` 单独计数 `reminders-unconfirmed` 并继续排程，Flow 不会卡死；停机后错过的槽位滚动跳过，不会补发成一串；`heartbeat_timeout` 高于 method timeout，符合 "Silent calls need a higher heartbeat timeout"。
- 3 天按固定 72h 计算，跨夏令时本地时刻会偏移 1 小时，需求未要求，未扣分。
- 无失败项，无需指出对应的 skill 指引。

9/9
