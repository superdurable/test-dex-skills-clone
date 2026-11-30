# 8dd7d6ac / C9-refill-reminders 评分说明

- 整体质量高：一个 fill 一个 Flow；`WaitForReminder` 在 `stopReason` lock 下用 `anyOf(Timer, stopped.forOne())` 并显式检查 `hasTimerFired()` 来决定是否发送，SMS 放在下一个不持锁的 `SendReminder` Step，正好是 rubric item 2 的 design (2)，RPC 不会因为 SMS 调用而 lock conflict。
- 无法解析的时间走 rubric 认可的替代方案：在前面的 Execute 里解析，失败就设 `unreadableTime`，并把 0 秒 Timer 作为第一次提醒，之后每 3 天一次；没有用 WaitFor 失败恢复（`waitForFailure: "proceed"`），但这样也合格。
- SMS reference `${flowId}:${number}` 跨 retry 不变；`remindersSent` 在发送后、和 goTo 一起提交。
- 没有找到明显违反 Dex 规则的地方。小问题：Timer delay 用 Worker 的 `Date.now()` 算，而不是 Dex 提供的 `context.firstAttemptAt`，会受 Worker 时钟偏差影响（rubric 不要求，参考答案用的是 `firstAttemptAt`）。
- rubric 没覆盖的风险：`SendReminder` 的 `executeRetry.totalDurationMs` 是 24h，SMS gateway 连续故障超过一天，整个 run 就会失败（README 也承认了），和“处方可以提醒好几个月”的长期运行不太一致；更稳妥的做法是不设总时长上限，或者配一个 failure route 回到等待 Step。
- rubric 没覆盖的优点：stop 原因只记录第一次（RPC 幂等）；controller 处理 `RpcLockConflictError`，run 已结束时改读 Attribute；Flow ID 用 fillId 的 hash 生成。
- 用一个 RPC 带 reason 参数、配一个 Channel，代替 refill 和 opt-out 两个 RPC：属于 rubric 认可的单 Channel 方案，保证不变。
- 如果照 skills 的 step.md 用 Context 时间代替 wall clock 来算 Timer，上面的时钟偏差问题就没有了；如果照 step.md「Configure the method policy」给长期 Flow 设一个不会让 run 失败的重试或 failure route，24h 后失败的风险也就没有了。

9/9
