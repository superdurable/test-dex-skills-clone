# C9-refill-reminders / 1422f257 评分笔记

- 整体质量高：一个 `PrescriptionReminderFlow` 每张处方，`RemindPatient` 自循环，`any_of(end-signal, Timer)` 等待；解析放在 `ScheduleFirstReminder` 的 Execute（rubric 接受的替代设计），不可读时间走 `Wait::skip_immediately` 立即发送并在 `first-reminder` 记 `readable=false`；SMS reference 为 `<flow id>-reminder-<n>`；compile 与 visualize 均通过。
- 最严重的 Dex 规则问题：`RemindPatient` 声明了 `execute_lock(ENDED_REASON.lock())`，并在锁内调用 SMS gateway，且 `execute_retry` 最多 5 次、总时长 5 分钟（flow.rs:221-230, 257）。skills `dex-app-builder/SKILL.md` "Locks cover short commits only" 与 `self-check.md` 明确禁止在做外部调用的 Step 上持 Execute lock：锁会贯穿重试和 backoff。gateway 不稳时，refill/STOP RPC 会连续 `RpcLockConflict`，而 controller 只重试约 12 次（约 30 秒，controller.rs:68-85）后再调一次，药剂师的操作可能直接失败。README 自称这是"deliberate exception"，但规则没有例外。
- rubric 第 2 项明确把"RPC 写持久化 ending + 与发送 Execute 共享锁"列为可通过设计，所以这个问题不扣分；这是 rubric 与 skills 规则之间的冲突，rubric 应改为要求锁内只做短提交（例如锁内检查并写"已决定发送"，发送放到无锁的后续 Step）。
- 次要问题：首个 Timer 的 delay 用 Execute 里的 `SystemTime::now()`（Worker 时钟）计算，而非 Dex 提供的 `first_attempt_at`；Execute 结果会被提交，确定性没有问题，但会受 Worker 时钟偏差影响，rubric 没有覆盖这一点。
- 次要问题：gateway 超时重试用尽后进入 `RecordUndeliveredReminder`，计入 `reminders-not-delivered`，但短信可能已发出，`reminders-sent` 可能少算；README 已说明是"delivery unknown"，算可接受的取舍。
- rubric 未覆盖的优点：`end_reminders` 先写者胜、重复 RPC 返回已存原因；start 用完整请求的 hash 作 request ID 加 `Disallow`；永久拒绝路径不卡住流程。
- 如果遵守 skills "Locks cover short commits only"（以及 patterns.md "Keep the locked Execute short ... Put side effects ... in the next Step"），就能避免上面的锁问题。

rubric_passed/rubric_total: 9/9
