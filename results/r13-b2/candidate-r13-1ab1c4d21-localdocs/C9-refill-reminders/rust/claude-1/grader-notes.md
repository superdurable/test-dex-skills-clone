# C9-refill-reminders / 83943462 评分说明

- 整体质量较高。Rust 代码 compile 通过，visualize 也通过。SMS 调用用的是提供的 gateway，reference 为 `rx-<id>-reminder-<n>`，跨重试保持稳定。services log 里 timeout_after_apply 之后的重试被 gateway 去重，没有重复发送。
- 停止逻辑用的是 rubric 设计 (2)：`EndReminders` RPC 和 `DecideReminder` 共用 `ENDED_BY.lock()`，SMS 在没有锁的 `SendReminder` 里发送，所以发送时 refill/STOP 不会被锁挡住。用一个 Channel 带 reason payload 是允许的替代方案。
- 时间无法读取时，走"先在 Execute 里解析再分支"这个替代方案。flag 可以读到，第一次提醒立即发送，run 不会失败或卡住。SMS 一直失败时，6 小时后转到 `SkipFailedReminder`，计入 failed 后继续下一次提醒。
- 最严重的问题（item 1 失败）：后续等待不是 3 天的 Timer，而是"anchor + n*3d - Worker 当前时间"。到期时间已过时，`Wait::skip_immediately()` 会直接跳过等待。所以首次时间填在过去（例如两个月前），或者 Worker 停机超过 3 天，都会连发多条积压的提醒，违反"之后每 3 天一次"，等于骚扰患者。
- WaitFor 用 Worker 时钟（`SystemTime::now`）算 delay，没有用 `Context::first_attempt_at`。Timer 的截止时间是 Server 记录 WaitFor 结果的时间戳加上 duration（SKILL.md "Timers"），所以会有时钟偏差，但不算违反规则。
- rubric 没覆盖到的好的地方：controller 遇到 `RpcLockConflict` 会退避重试；run 关闭之后，用 query-only RPC 读回已记录的 ended_by（SKILL.md 说明 snapshot RPC 可以读已关闭但还保留的 run）。
- rubric 没覆盖到的问题：缺少"过期补发"的上限或合并逻辑。rubric 也没有检查首次时间在过去时的行为（reference 的做法是 delay 取 0 立即发送，之后按 3 天的 Timer）。
- 怎么避免：按 SKILL.md "Timers" 的说法，每次发送后的下一次提醒是一个新的相对 Timer，固定为 3 天。或者 anchor 已过期时只发一次，然后从当前时间重新起算。这样就不会连发。
- 8/9
