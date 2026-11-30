# C9-refill-reminders / e89d4157 评分说明

- 整体质量：高。一个 prescription 对应一个 Flow；WaitFor 用 `AnyOf(END_SIGNAL.for_one(), Timer)`，在持有 `ended-by` lock 的 `AwaitReminderTime.execute` 里决定是否发送，SMS 在不加锁的 `SendReminder` 里发出，符合 rubric 第 2 项的设计 (2)。reference `<flowId>:reminder:<n>` 稳定，sent count 和 `ended-by` 都能从 Client 读到。编译和 `dexcli visualize` 都通过，worker 日志显示 agent 实际跑过 timeout-after-send 场景。
- 最严重的 Dex 规则问题：没有违规的地方，只有两处偏离：(1) `AwaitReminderTime.execute` 不通过 Context 检查 Timer 是否触发，而是检查持久化的 `ended-by`。因为 RPC 在同一次提交里写 Attribute 并 publish，这样做等价，而且更强，所以判通过，但字面上偏离了 timer.md 的 "check whether the Timer fired, through the Context"。(2) WaitFor 用 Worker 时钟 `datetime.now()` 计算剩余 delay，没有用 Dex 提供的 `first_attempt_at`，Worker 和 Server 时钟偏差会让触发时刻偏移。
- rubric 没覆盖、偏负面的地方：每次提醒都锚定在 `anchor + n*3 days`。如果 Worker 长时间不可用（超过 3 天），恢复后好几次到期的提醒会连续发出（delay 都是 0），患者会在短时间内收到多条不同的提醒，不符合每 3 天一次的业务意图。按 reference 每轮用固定 3 天 Timer 就不会这样。
- rubric 没覆盖、偏负面的地方：`SendReminder` 重试 8 次都失败后转到 `SkipFailedReminder`，只记 `send-failures`，不加 sent count；但网关可能已经发出，这时 pharmacist 看到的数量会偏少。DST gap 内的时刻被向前顺延，不标记为 unreadable（rubric 不计分）。
- rubric 没覆盖、偏正面的地方：用 `on_execute_failure_proceed_to` 让 SMS 持续失败时不会卡住整个系列；controller 对 `RpcLockConflictError` 做了有上限的退避重试，Flow 结束后返回 already-ended。
- 可避免偏离的 skill 指导：python/primitives.md 的 Context values（用 Dex 提供的时间，不用 `datetime.now()`）；timer.md Rules（在 Execute 中通过 Context 检查 Timer）；patterns.md Reminder 骨架（每轮 `Timer(interval)`，没有补发堆积）。
- 9/9
