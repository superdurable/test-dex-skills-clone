# C9-refill-reminders / b6a69f61 评分备注

- 整体质量高：一个 Flow 对应一个处方；`PlanFirstReminder` 在 Execute 里解析时间并算出首个延迟（读时钟算 schedule，提交值为准，符合 skill），`SendReminder` 用 `AnyOf(Timer, end-requested)` 循环，3 天间隔是生产默认值；compile 和 visualize 都通过。
- 结束逻辑：两个 RPC 在 `ended-by` 锁下写原因并 publish 同一个 Channel（单 Channel + 原因 Attribute 是允许的替代方案）；Execute 发送前检查 `ENDED_BY`，而不是显式检查 Timer。因为 RPC 写 Attribute 和 publish 是同一次提交，这个检查和"Channel 未触发即 Timer 触发"等价，而且还能挡住 Timer 触发后、Execute 快照前提交的结束请求。SMS 调用不持有 RPC 共享的锁，属于 design (1)。
- 不可读时间走 Execute 里解析后分支的替代方案：立即发送、`schedule-status=UNREADABLE`，原始文本存入 `unreadable-input`，解析异常全部被吞掉，不会失败或卡住。
- 最严重的 Dex 规则问题：无。
- rubric 没覆盖的小缺陷：`REMINDERS_SENT` 写的是 `input.occurrence`（refill_reminder_flow.py:121），而 `SkipFailedReminder` 跳过失败的那次也会让 occurrence 加 1，所以有跳过之后已发送数会多算（可以结合 `send-failures` 推算，但字段语义不准确）。
- rubric 没覆盖的加分点：重试耗尽后用 `on_execute_failure_proceed_to(SkipFailedReminder)` 跳过，避免 Flow 永久失败；Execute 设置了明确的 retry 上限和 total duration；start 用 request_id 和 DISALLOW 防止重复启动；测试用 `skip_timer` 而不是缩短生产间隔。
- 这个计数偏差不是 skill 规则问题；把计数改成"读出后加 1"、只在真正发送后递增，就能避免。
- 9/9
