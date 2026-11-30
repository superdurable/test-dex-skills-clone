# 评分笔记 af9cec0b（C9-refill-reminders，Python）

- 整体质量：较好。单 Flow per prescription，ScheduleReminders 解析时间并在不可读时设置 `schedule-note` 立即发送，SendReminder 用 `Wait.any_of(END_SIGNAL.for_one(), Timer)` 循环，SMS reference 由 Flow ID 加序号派生，计数与结束原因都是 Attribute，controller 完整。compile 与 visualize 均通过。
- 最严重的 Dex 规则问题：`SendReminder.execute` 持有 `ENDED_BY.lock()`（flow.py:107），而 `end_by_refill` / `end_by_stop` RPC 也取这个锁（flow.py:160,164），却在锁内调用 `self._gateway.send`（flow.py:121）。发送及其最多 6 次、10 分钟的重试期间，患者的 refill/STOP RPC 都会 lock conflict 失败；作者在 README 中承认并以 controller 重试兜底，这正是 rubric 第 2 项明确列出的失败形态，analyzer 也报了 `locked_method_external_call`。
- 对应 skill：SKILL.md「No external call under a lock that an RPC takes」及 core/attribute.md:48，要求在锁内只决定并提交，下一个不加锁的 Step 再调外部系统；照做即可通过第 2 项。
- 次要问题（rubric 未扣分）：`wait_for` 用 `datetime.now()`（Worker 时钟）计算首个 Timer 延迟（flow.py:92），参考答案用 Context 提供的首次尝试时间；skill 允许读时间计算 schedule，故不扣分，但 Worker 时钟偏差会直接影响首次提醒时间。
- rubric 未覆盖的优点：`SendFailed` 通过 `on_execute_failure_proceed_to` 记录失败并继续下一次提醒，避免 Flow 卡死；对 DST 不存在时间判为 unreadable；start 用稳定 request_id 保证重试安全。
- rubric 未覆盖的缺点：END_SIGNAL 只作唤醒，结束判断依赖 Attribute 而非 Channel 结果，正确性依赖共享锁；去掉锁改为两段式时需同时调整判断逻辑。

8/9
