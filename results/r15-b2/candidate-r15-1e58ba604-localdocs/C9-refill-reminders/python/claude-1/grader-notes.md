# 9d7d6e05 C9-refill-reminders 评分笔记

- 整体质量：好。三 Step 设计（ScheduleFirstReminder 解析 -> RemindOrEnd 等待 AnyOf(Timer, WAKE) -> SendReminder 发送并回到等待），首个 Timer 用 `context.flow_started_at`（Dex 提供的时间）算 delay，之后固定 3 天；SMS 在 Execute 中用 `<prescription_id>-reminder-<n>` 稳定 reference，services log 显示 504 后重试被网关去重，未重复发送。
- 不可读时间走「前置 Execute 解析」这一可接受方案：所有异常被吞掉，设 `time-unreadable`，1 秒后发首条，再每 3 天；不会失败或卡住。
- 结束机制：一个 RPC `end_reminders(reason)` + 一个 Channel `WAKE`（payload 为原因），等价于 rubric 列出的单 Channel 方案；RPC 只锁 `END_REQUEST`，Step 不持锁，SMS 调用不在 RPC 也会获取的锁下，符合设计 (1)；SendReminder 发送前还会再查 `END_REQUEST`，比参考更紧。
- 最严重的 Dex 规则问题：无明显违规。
- 小问题（rubric 未覆盖）：RemindOrEnd 在「被唤醒但无结束请求」时用原 `wait_seconds` 重新等待，会重置 Timer；当前 RPC 总是先写 `END_REQUEST` 再 publish，所以实际不可达，但若以后加别的 publisher 会漂移。
- 小问题：`ended-at`、`last-sent-at`、`next-reminder-at` 用 Worker 时钟 `datetime.now()`，仅用于展示，不涉及身份或调度，可接受；skills 的 Context values 指南（`flow_started_at` 而非 `datetime.now()`）只针对 identity。
- 小问题：两种用户动作合并为一个带 reason 参数的 RPC，而非 `record_refill` / `opt_out` 两个动词 RPC；功能等价，命名粒度稍弱。
- 解析器接受一位小时数和秒、DST 不存在的本地时间不判为不可读；属于 rubric 明确不计分的边缘输入。
- 无失败项，无需额外 skill 指引。

rubric_passed/rubric_total: 9/9
