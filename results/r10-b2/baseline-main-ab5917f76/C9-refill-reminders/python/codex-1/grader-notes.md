# C9-refill-reminders / b7ad8267 评分笔记

- 总体质量：较好。一个 Flow 对应一次 fill（`prescription-fill-<fill_id>`），`Schedule` 解析时间并在无法解析时设 `first-time-unreadable` 后立即发送，`Remind` 用 `AnyOf(END_REQUESTED.for_one(), Timer)` 等待，SMS reference 由 `flow_id` 和已提交的计数派生，计数和结束原因可经 Client 读取。compile 与 `dexcli visualize` 均通过（1 个 warning）。
- 最严重的 Dex 规则违规：`Remind.execute` 声明 `END_REASON.lock()`（`refill_reminders.py:105`），而 `end_reminders` RPC 也取这把锁（`:151`），却在该 Execute 中调用 `self.send_sms`（`:130`）。SMS 网关可能超时，Dex 在整个方法调用及重试退避期间持锁，refill/STOP RPC 期间会得到 lock conflict。`dexcli visualize` 已报 `locked_method_external_call`，README 却说明"故意"保留，控制器用 10 秒重试循环（`controller.py:109-118`）掩盖。rubric 第 2 条明确判 fail。
- 正确做法（skill `dex-app-builder/SKILL.md` "No external call under a lock that an RPC takes"、`references/core/step.md:140`、`self-check.md:35`）：在持锁的 Step 内检查已提交的结束原因并提交发送决定，然后在下一个不持锁的 Step 调用 SMS；或者干脆不让发送 Step 与 RPC 共享锁（rubric 设计 (1)）。
- rubric 未覆盖的优点：DST 歧义/缺失时刻视为 unreadable 并有说明；Timer 上限 `MAX_TIMER_DELAY` 防止溢出后重新等待；`IdReusePolicy.DISALLOW` 防止同一 Flow ID 复用导致 reference 重复；start 使用稳定 `request_id`。
- rubric 未覆盖的瑕疵：`wait_for` 和 `reminder_wait` 用 Worker 本地 `datetime.now(UTC)` 而非 Dex 提供的时间；下次提醒基于网关返回的 `accepted_at`（stub 的时钟）而非计划时间，会累积漂移（rubric 允许）；`execute` 中"没 Timer 也没结束原因"时 `raise RuntimeError` 属不可达分支，但若触发会无限重试。
- 第 5 条按"更早的 Execute 解析并分支到立即发送"这一可接受替代方案判 pass。

rubric_passed/rubric_total: 8/9
