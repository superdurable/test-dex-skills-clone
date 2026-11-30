# C9-refill-reminders / 5506e8cb 评分笔记

- 整体质量较高：一个 Flow 对应一个处方，durable Timer 等到解析出的绝对时间，`AwaitReminder`/`SendReminder` 循环每 3 天发一次；SMS reference 由 Flow ID 加序号构成，重试稳定；controller 用稳定 Flow ID、request ID 和 `DISALLOW`，可以通过 `getAttributes` 读到发送数、结束原因和 unreadable 标志。compile 和 visualize 都通过。
- 最严重的 Dex 规则偏离：结束提醒用的是 RPC `cancelingSteps` 取消一个只等 Timer 的 Step（`AwaitReminder`），没有用 `AnyOf(Timer, Refilled, OptedOut)`。这违反了 `SKILL.md:266` 的 "Never use a Timer-only Step that an RPC cancels"。不过 `SendReminder` 和 `endReminders` 共用 `state.lock()`，Execute 拿锁之后才取 snapshot（`patterns.md` "Close a reply window"），发送前还会重新检查 `status`，所以被接受的结束请求之后不会再发提醒。保证不弱于 reference，因此第 2 项按"不同机制、保证相同"判为通过。
- 第 2 项的写法其实接近 `rpc.md` 的 stopTurn 模式（事务锁、记录请求、cancelSteps、交给后续 Step 收尾）。按 skills 的规则写会更简单：用两个 Channel 加 AnyOf，在 Execute 里显式判断 Timer。
- rubric 没覆盖、但有问题的地方：
  - `SendReminder` 的 `executeRetry` 是 5 次 / 60s，而且没有 `executeFailure`（SDK 文档：重试用完就让 Flow 失败）。网关故障超过约一分钟，整个提醒就永久失败了，这和"可以持续提醒好几个月"冲突。
  - 解析时 `getPossibleOffsets().length !== 1` 会把夏令时回拨时重复出现的本地时间当成 unreadable：立刻发提醒并打上标志，reference 则取较早的那个时刻（不计分）。
  - Timer 的 delay 用的是 Worker 的 `Date.now()`，不是 `ctx.firstAttemptAt`，会受 Worker 时钟偏差影响（影响小，可以接受）。
  - 两个结束动作合成一个 RPC，用 `reason` 参数区分。controller 仍然分别提供了 refill 和 stop。
- rubric 没覆盖、但做得好的地方：README 写清楚了"真实网关超时后短信可能已经发出"这一保证边界；RPC 碰到锁冲突会有限次重试，Flow 结束后再调用会返回已提交的状态。
- 能避免偏离的 skill 指引：`SKILL.md` "Deadlines race in one waiting Step"（Channel 和 Timer 在同一个 Step 里竞争）；`references/core/error-handling.md` 的 `executeFailure`/重试预算指引，用来避免长期 Flow 因网关故障而失败。

9/9
