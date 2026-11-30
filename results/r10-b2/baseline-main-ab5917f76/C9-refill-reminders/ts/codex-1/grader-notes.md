# abd3e5ee / C9-refill-reminders 评分说明

- 总体质量：较高。一个 Flow 对应一个处方；首次提醒用 durable Timer 到达解析出的时刻，之后每 72h；Execute 显式检查 `hasTimerFired()`；SMS reference 由 `flowId` + 提醒序号派生；不可读时间在首个 Execute 分支为立即发送并置 `unreadable-time`；编译和 `dexcli visualize` 均通过。
- 最严重的 Dex 规则违反：`SendRefillReminder` 的 Execute 声明了 `stopReason.lock()`（`src/refill-reminders.ts:98`），refill 和 STOP 两个 RPC 也拿同一把锁（`:166`、`:171`），而 Execute 在锁内调用 `sendSms`（`:132`）。Dex 在整个方法调用期间（包括重试和 backoff）都持有这把锁。假网关第一次发送一定报超时，所以每次提醒都至少会重试一次，期间 RPC 会以 `RpcLockConflictError` 失败。visualize 的 `locked_method_external_call` 警告指出了这一点，作者没有处理。这正是 rubric 第 2 项写明的 Fail。
- 加重因素：`executeRetry` 没有设置最大次数或总时长（`:101`）。网关一直失败时，锁会被无限期持有，停止 RPC 也会一直失败；controller 只重试 10 秒（`controller.ts:61`），之后就把错误返回给药剂师。
- rubric 没覆盖、做得好的地方：`IdReusePolicy.DISALLOW` 加 `deadEnd()` 保留已结束的报名，防止 Flow ID 复用；RPC 幂等，后到的动作返回第一次记录的原因；`disambiguation: "reject"` 把夏令时切换造成的歧义时间当作不可读；`waitFor` 把延迟向上取整到秒，避免提前发送。
- rubric 没覆盖、做得不好的地方：假 SMS 用文件系统保存收据，并用 mtime 当 `acceptedAtMs`，比题目要求的“返回固定结果”复杂；下一次提醒时间以网关接受时间为基准，会随发送延迟漂移（rubric 不要求补偿）。
- 怎样能避免这项失败：遵守 SKILL.md 的 “No external call under a lock that an RPC takes”，在锁内只提交发送决定，下一个不加锁的 Step 再调用 SMS；或者按 “An accepted grace takes no lock” 和 patterns.md 的 Reminder 模式，让 RPC 不拿锁，只 publish 到 Channel。两种做法都符合 rubric 第 2 项允许的设计。
- 结果：8/9
