# 4b0c14a9 / C9-refill-reminders 评分笔记

- 总体质量高：三个 Step（ScheduleFirstReminder 解析时间 -> AwaitReminderOrEnd 竞争 Timer 与结束 Channel -> SendReminder 发短信），编译和 `dexcli visualize` 均通过，无诊断。
- 结束语义采用 rubric 的设计 (2)：`AwaitReminderOrEnd` 的 Execute 持有 `END_REASON` 锁做发送决定（`flow.rs:152,175-187`），RPC 拿同一把锁；短信调用在无锁的 `SendReminder` 中（`flow.rs:196-226`），符合 "No external call under a lock that an RPC takes"。`SendReminder` 再查一次 `END_REASON`，更严格。
- Execute 显式用 `has_any_timer_fired()` 判断 Timer，而不是靠“Channel 没结果”推断，符合 "Race replies with the deadline"。
- 去重引用 `<flowId>:sms:<n>`，n 来自已提交的 `reminders_sent`，重试稳定；`StepDurability::Sync`；伪网关第一次模拟“已接收但超时”，体现了去重场景。
- 无法解析的时间走 rubric 认可的替代方案：先在 Execute 解析，失败则 `chosen_time_unreadable=true`、到期时间设为 `flow_started_at`，零延迟 Timer 立即发送，之后正常 72 小时。
- 最严重的 Dex 规则问题：无。轻微点：WaitFor 用 Worker 的 `Utc::now()` 计算延迟（skill 的 Fine 列表允许“读时间计算日程”，但参考答案用 Dex 提供的 `first_attempt_at` 更稳健，不受 Worker 时钟偏差影响）；`MissingReminderTimer` 是理论上不可达的错误分支，若触发会让 Step 一直重试。
- 后续提醒间隔从“确认发送时刻 + 72h”算起，而不是上次计划时刻，会随发送延迟漂移；题目和 rubric 不要求补偿漂移，可接受。
- 对超过 i32 秒的 Timer 做分段重查（`TIMER_RECHECK`），属过度设计但无害。
- rubric 未覆盖的优点：Start Request ID 由完整启动请求哈希得出、配合 `ignore_already_started` 与默认拒绝复用；controller 对 `RpcLockConflict` 做有界退避，对已关闭 Flow 读取 `END_REASON` 对账。
- rubric 未覆盖的缺点：`reminders_sent`、`next_reminder_at` 与 flag 合在一个 `schedule` Attribute 中，可读但命名不如分开的 Attribute 直观。
- 无失败项，无需额外 skill 指引。

9/9
