# 5973059b / C9-refill-reminders 评分说明

- 整体质量：结构清晰，一个 prescription 一个 Flow，ParseSchedule -> SendReminder 循环，SMS reference 由 flowId + slot 构成，unreadable time 走"立即发送"的替代路径并给出 pharmacist 可读的 `schedule-status`，解析在 Execute 内且不会抛错，编译和 `dexcli visualize` 均通过。
- 最严重的 Dex 规则违反：`SendReminder` 声明 `executeLockAttributes: [endedBy.lock()]`，同时在同一个 Execute 里调用 `sendSms`（含最多 4 次、120s 的重试），而 `recordRefill` / `recordPatientStop` 也拿 `ended-by` 锁。发送期间 refill 或 STOP 的 RPC 会被 lock conflict 拒绝；controller 只重试 40 x 250ms = 10s，超出后直接抛错。`dexcli visualize` 已给出 `locked_method_external_call` 警告却未处理。rubric 第 2 项因此 fail。
- 正确的修法（rubric 设计 2）：在加锁的 Step 里检查 `endedBy` 并提交"要发送"的决定，然后 goTo 一个不加锁的 Step 去调用 SMS gateway；或者干脆不加锁、在 Execute 里显式检查 Timer 是否触发（设计 1）。
- 次要问题：WaitFor 的 Timer delay 用 `Date.now()`（Worker 时钟）计算，参考答案用 `context.firstAttemptAt`；`nextSlot` 也用 `Date.now()`。在允许的调度误差内，不扣分，但 Worker 时钟偏差会直接影响首次提醒时间。
- 设计选择：RPC 同时写 `ended-by` Attribute 并发布 Channel，Execute 不显式检查 Timer 而是在锁下读 `ended-by`；在锁成立的前提下语义正确，但正是这个锁导致了上面的违规。
- rubric 未覆盖：发送失败（`rejected` 或重试耗尽）走 `RecordSendFailure` 计数并跳到下一个 slot，`reminders-failed` 可读，这是加分的健壮性处理；宕机后跳过已过期的 slot 而不是连发，也合理。`startReminders` 用 requestId + `ignoreAlreadyStarted` 区分重复请求和冲突，较周到。
- 可避免失败的 skill 指引：`dex-app-builder/SKILL.md` 的 "No external call under a lock that an RPC takes"，以及 `references/core/attribute.md:48`、`references/core/step.md:140`、`references/core/self-check.md:35` 的同一条规则；时钟问题对应 `references/typescript/primitives.md:110-111`（用 Dex 提供的时间，不用 `Date.now()`）。

rubric_passed/rubric_total: 8/9
