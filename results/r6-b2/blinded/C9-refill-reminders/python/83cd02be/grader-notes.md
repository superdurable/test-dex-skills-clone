# C9-refill-reminders / 83cd02be 评分笔记

- 整体质量高：每个处方一个 `PrescriptionReminderFlow`，`SendReminder` 等待 `AnyOf(END_REQUESTS.for_one(), Timer)` 并循环回自身，Execute 先查 `ended-by` 再查 `has_timer_fired()` 才发送；SMS reference 按处方 ID 和序号生成，重试稳定；compile 和 visualize 都通过，5 个真实 server 测试全部通过。
- 不可读时间走 rubric 认可的替代方案：`PlanFirstReminder` 在 Execute 里解析，失败时 delay 0、写 `first-time-unreadable`，之后正常 3 天一次。
- 最严重的 Dex 规则问题（rubric 不计分）：`SendReminder.execute` 持有 `ENDED_BY` 锁调用 SMS gateway（flow.py:84-89），并配置 5 次尝试、总计 30 分钟的 retry。skills `core/patterns.md` 要求被锁的 Execute 保持短小，把 provider 调用放到下一个 Step。gateway 慢或一直失败时，refill/STOP RPC 会在长时间内收到 lock conflict；controller 只做约 4 秒的有界重试（app.py:85-94），之后抛出 `RpcLockConflictError`，调用方如果不重试，这次 STOP 或 refill 就会丢掉。
- 次要问题：首次提醒的 delay 用 Worker 时钟 `datetime.now()` 计算（flow.py:69），没有用 Dex 提供的 `context.first_attempt_at`；结果会持久化在 Step input 里，所以只算可接受的偏差。另外，年份很小的输入（如 `0001-01-01 00:30 Europe/Berlin`）在 `astimezone` 时会抛 `OverflowError`，这个异常没有被捕获，Step 会一直重试（rubric 明确不计年份小于 100 的情况）。
- rubric 漏掉的好处：RPC 和发送 Execute 共用一把锁，连已经决定发送的那条提醒也能挡住（比要求更强）；`SkipFailedReminder` 让 gateway 持续失败时 Flow 也不会卡住，并且沿用同一个 reference。
- rubric 漏掉的坏处：上面说的锁持有时间过长；另外 `waiting-execution` 这个 Attribute 只是给测试钩子 `skip_timer` 定位 Step 执行用的，不属于业务状态。
- 避免上述问题的 skill 指引：`core/patterns.md`「Keep the locked Execute short ... Put side effects ... in the next Step」和「Give the locked Execute an explicit short retry budget」；`python/primitives.md` 中关于 Context 时间值的说明。

9/9
