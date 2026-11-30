# 38254b53 / C9-refill-reminders 评分说明

- 整体质量：较好。一个 Flow 一张处方，`ScheduleFirstReminder` 在 Execute 里解析时间（rubric 接受的替代设计），`SendReminder` 用 `AnyOf(STOP_SIGNAL.for_one(), Timer)` 自循环，reference 由 `flow_id` 和序号派生，504 timeout-after-apply 按已发送处理，services log 无重复 apply。
- 最严重的 Dex 规则问题：`SendReminder` 的 Execute 声明了 `STOP_REASON.lock()`（reminder_flow.py:128），并在持锁期间调用 `self.gateway.send`（reminder_flow.py:154）；`end_reminders` RPC 也取同一把锁（reminder_flow.py:193）。发送和 45s 的重试期间 refill/STOP RPC 会 lock conflict。`dexcli visualize` 已给出 `locked_method_external_call` warning，agent 没有修正，而是在 controller 里重试 `RpcLockConflictError`（controller.py:89），README 还论证"持锁的发送可以完成"——rubric 明确判此为 fail。
- 第 2 项另一个弱点：Execute 不显式检查 Timer 是否触发，而是在锁内读持久化的 `STOP_REASON`；若把发送挪到下一个不持锁的 Step，这就是 rubric 的设计 (2)，可以通过。
- rubric 没覆盖的点（坏）：`wait_for` 用 `datetime.now(UTC)` 计算 delay（reminder_flow.py:135），读的是 Worker 时钟而不是 Context 提供的时间；因为目标时刻是持久化的绝对时间，重试时偏差很小，不影响评分。`dead_end()` 让停止后的 run 永不结束，只为保留 Attribute 和 Flow ID，设计上可商榷。
- rubric 没覆盖的点（好）：发送失败时用 30s 持久 Timer 重试同一 reference，并有 `on_execute_failure_proceed_to(RescheduleUnconfirmedSend)` 兜底；`delivery_uncertain` 让药剂师看到不确定送达。歧义的 fold 时间被当作 unreadable（与参考取较早时刻不同，不计分）。
- 可避免失败的 skill 指引：`dex-app-builder/references/core/attribute.md:47` 与 `references/core/self-check.md:35`、`SKILL.md:403`（"Short locked methods"）——在锁内决定并提交，在下一个不持锁的 Step 调用外部系统。按此拆分即可通过第 2 项。

8/9
