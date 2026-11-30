# C9-refill-reminders / 86dcb8b6 评分笔记

- 总体：设计正确、简洁。一个 Flow 对应一张处方；首次 Timer 按输入时区算出的绝对时刻计算 delay，之后每 3 天一次；两个 RPC 写 `end-reason` 并发布到一个 Channel（单 Channel 加原因 payload 属于接受的替代方案）。`AwaitReminder` 明确检查 `has_timer_fired`，SMS reference 由 `flow_id:sequence` 派生，在重试之间保持稳定。编译和 visualize 都通过，所用 API 已在 `dex-python-sdk==1.45.17` 的 wheel 中核实存在。
- 不可读时间走了接受的替代方案：先在 `ScheduleFirstReminder.execute` 里解析，失败时设置 `time-unreadable`，并用 0 秒 Timer 立即发出第一条提醒，不会失败或卡住。
- 最严重的 Dex 规则问题：`SendReminder` 的 `execute_lock_attributes=(END.lock(),)` 在持锁期间调用 SMS gateway，而且没有设置较短的重试预算（`reminder.py:73-81`）。这违反 self-check「No Execute lock is held by a Step that makes a slow external call」和 `core/attribute.md`「Do not hold a lock across ... a slow external call」。gateway 变慢或重试时，refill/STOP RPC 会持续遇到 lock conflict，controller 只做 5 秒的有界重试（`controller.py:55-63`）。README 承认这是有意为之的例外。rubric 第 2 条明确接受这种用锁挡住发送的做法，所以不扣分。
- 次要问题：`wait_for` 用 Worker 时钟 `datetime.now()` 计算剩余 delay（`reminder.py:61`），没用 Dex 提供的 `context.first_attempt_at`，Worker 之间的时钟偏差会影响首次提醒的时间；DST 重复的本地时间被当作不可读，于是立即发送，而不是取较早的时刻；Timer 没有 condition ID，测试无法用 SkipTimer 跳过（`core/patterns.md` 的 Polling 一节）。
- rubric 没覆盖到的地方：没有检查 Execute 持锁期间做外部调用、Step 的重试预算和 Timer condition ID；等待和发送拆成两个 Step（AwaitReminder/SendReminder），保证不变，所以第 1 条判通过。
- 如果遵循 `core/patterns.md`「Keep the locked Execute short ... Put side effects ... in the next Step」和 `python/primitives.md` 中用 Dex 时间而不用 `datetime.now()` 的指引，就能避免上面的锁和时钟问题。

rubric_passed/rubric_total: 9/9
