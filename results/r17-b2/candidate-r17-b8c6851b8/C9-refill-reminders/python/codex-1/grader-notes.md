# C9-refill-reminders / fa307bed 评分笔记

- 总体质量高：每个 fill 一个 `PrescriptionReminderFlow`，`SetFirstReminder` 在 Execute 里按输入时区解析（无法解析则用 `flow_started_at` 立即发送并记 `first_reminder_unreadable`），`WaitForReminder` 等 `any_of(Timer, ENDED.for_one())`，`SendReminder` 用 `refill-sha256(flow_id)-n` 稳定 reference 调 SMS，504 按服务文档计为已发送，其他失败经 15s Timer 用同一 reference 重试；服务日志无重复生效。
- 结束逻辑严谨：`end_reminders` RPC 在 `END_REASON` lock 下写原因并 publish，发送 Step 在同一 lock 下复查原因，refill/STOP 提交后不会再有新提醒。
- 最严重的 Dex 规则问题：`SendReminder` 持有 RPC 也要取的 `END_REASON` lock 时做外部 SMS 调用（`flow.py:157`，`dexcli visualize` 报 `locked_method_external_call`）。skill 规则是"Keep external calls out of Step methods ... that hold a lock an RPC takes"，推荐在 lock 下决定、在下一个无 lock 的 Step 调用。本解用单次有界尝试（6s/12s、`maximum_attempts=1`、退避走无 lock 的 Timer）、RPC `lock_wait=20s` 和控制器对 `RpcLockConflictError` 的 30s 重试来弥补，符合 rubric item 2 的"被拒调用方可恢复"条款，所以判 pass。
- 次要问题：`WaitForReminder.wait_for` 用 Worker 时钟 `datetime.now(UTC)` 算 Timer 时长（`flow.py:111`），而不是 Dex 提供的 `first_attempt_at`；Worker 时钟偏差会直接让首次提醒偏早或偏晚。rubric 只在括号里提到 reference 的做法，没有强制，未扣分。
- 次要问题：下次提醒按发送确认时刻 +3 天计算（`flow.py:166`），重试会让周期逐次漂移；rubric 不要求漂移补偿。
- rubric 漏看的点（好）：单 RPC 带原因参数、WaitFor 在已结束时 `skip_immediately`、`delivery_confirmation_pending` 让药剂师看到未确认的发送、解析拒绝不存在的本地时间。
- rubric 漏看的点（坏）：`dexcli visualize` 的 `declared_lock_unresolved` 是工具无法证明的误报（options 已声明 `END_REASON.lock()`），不是实际缺陷；`sms_reference` 只依赖 Flow ID，若保留期过后同一 fill ID 重启，reference 会与旧 run 重合（被网关丢弃而非重复），rubric 未覆盖。
- 若遵循 skill 的"Decide and record under the lock, then make the external call in an unlocked Step"，可消除 lock 跨外部调用的告警；若遵循 Python primitives 中使用 Context 时间而非 `datetime.now()` 的指引，可避免 WaitFor 依赖 Worker 时钟。

rubric_passed/rubric_total: 9/9
