# f4a5a3b9 C9-refill-reminders 评分笔记

- 整体质量较好：一个 Flow 对应一张处方，`ScheduleFirstReminder` 在 Execute 中解析带时区的时间（不可读时设 `time-unreadable` 并立即发），`AwaitReminder` 用 `AnyOf(Timer, stopSignal.forOne())` 等待，在 `endReason` 锁下决定发送；`SendReminder` 在未加锁的下一个 Step 调用 SMS，reference 为 `<flowId>:reminder:<n>`，重试被网关正确去重（services-log 显示 duplicate）。属于 rubric 第 2 项的设计 (2)。
- 客观检查：compile pass。harness 的 visualize 为 error（harness TypeScript 目录缺 package.json，属于工具故障）；我把 workspace 复制到 scratchpad 并 `npm ci` 后重跑 `dexcli visualize src/flow.ts`，valid=true、无 diagnostics，记为 pass。
- 最严重的 Dex 规则问题（第 2 项失败）：加锁 RPC `endReminders` 在锁冲突时会收到 `RpcLockConflictError`，controller（`src/main.ts:51-57`）不重试也不返回"稍后再试"，直接抛成 500，患者的 STOP 或续方可能没有记录。
- 第二个问题：`ScheduleFirstReminder` 不持锁写 `endReason = ""`（`src/flow.ts:60`）。Dex 提交不做隔离检查，若续方或 STOP 的 RPC 在这次 Execute 期间提交，会被覆盖；之后 `AwaitReminder` 消费了消息但因 reason 为空走 `goTo(AwaitReminder)`（`src/flow.ts:87`），静默丢掉结束信号，提醒会一直发下去。窗口只在启动时，但违反"Reminders end for good"。
- rubric 未覆盖的点：WaitFor 用 Worker 时钟 `Date.now()` 计算延迟而非 `firstAttemptAt`（在容忍范围内）；发送失败 12 小时后转 `SkipReminder` 计入 skipped，但 `timeout_after_apply` 下该短信可能其实已送达，计数会少算；RPC 接受任意字符串作为 reason，只靠 controller 限制取值；按上次到期时间 +3 天排期（有漂移补偿，优点）；用 `cancellationSignal` 和请求超时约束 HTTP 调用（优点）。
- 可避免失败的 skill 指引：`dex-app-builder/SKILL.md:107` 和 `references/typescript/error-handling.md:26`（锁冲突时用同一请求有界重试幂等 RPC，或返回 busy）；`SKILL.md:83-84`（提交不隔离，同一 Attribute 的所有写者必须共用锁，或在启动时用 InitialAttribute 设初值而不是在 Step 中无锁覆盖）。

rubric_passed/rubric_total: 8/9
