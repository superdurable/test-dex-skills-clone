# C9-refill-reminders / 2fa5b7e2 评分笔记

- 总体：设计正确且精简。`Schedule` 在 Execute 里解析时间（rubric 接受的替代方案），`Remind` 用 `any_of(STOP_SIGNAL.for_one(), Timer)` 自循环，SMS reference `<flowId>:reminder:<n>` 稳定；services-log 里 `timeout_after_apply` 之后的重发被 gateway 判为 `duplicate`，没有重复发送。
- Item 2 判通过的理由：Execute 不检查 `timer_fired`，而是检查 RPC 在同一次提交里写入的 `stop-reason`，再加上 wait 只有 Channel 和 Timer 两个条件，所以「没有 reason」就等于「Timer fired」。这个机制比参考答案更强：Timer 触发后、Execute 快照前提交的 STOP 也能挡住这次发送。RPC 只锁 `stop-reason`，Remind 不持有任何锁，SMS 调用不会阻塞 RPC。
- 最严重的 Dex 规则问题（rubric 未计分）：`dexcli visualize` 失败。两个 Step 类都缺 `# dex:group` 和 `# dex:explanation`，而且 Flow 源码里用了 `getattr`（flow.py:92,99,101，报 `dynamic_python`）。按 `references/python/python.md:211` 给每个 Step 加注释、直接访问 dataclass 字段，就能避免。
- 偏差 1：`Remind.wait_for` 用 Worker 的 `datetime.now()` 算 delay（flow.py:118），而锚点来自 Server 的 `flow_started_at`，两种时钟混用。按 `references/python/primitives.md`「Context values」用 `context.first_attempt_at` 算 delay，就能避开 Worker 时钟偏差。
- 偏差 2：后续的 delay 按 anchor+n*3d 计算，不是固定 3 天；发送失败时用同一个 n 回到 Remind 并退避，所以一次提醒可能跨好几次 Step 执行。每次执行仍然最多发一条。
- rubric 没覆盖到的问题：发送失败的路径没有上限，永久性错误（比如号码无效）会每小时重试一次，永远不停；发送超时但其实已经送达、随后又收到 STOP 时，`sent-count` 会少算 1（有 `unconfirmed-reminder` 标出这种情况）；夏令时跳过的本地时间会被悄悄接受；Schedule 写 `status=SCHEDULED` 可能覆盖 RPC 先写的 status，好在权威字段是 `stop-reason`。
- 其他：没有 pyproject/requirements 依赖锁定（job.json 的 notes 里有记录）；年份限制在 2000-2100。
- 9/9
