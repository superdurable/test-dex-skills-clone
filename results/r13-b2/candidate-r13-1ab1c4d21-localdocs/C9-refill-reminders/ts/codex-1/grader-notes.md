# 5fe81aa1 / C9-refill-reminders 评分说明

- 整体质量较高：每个 fill 一个 Flow，`InitializeReminders` 在 Execute 里用 Temporal 按给定时区解析时间（不可读时立即发送并置 `firstReminderTimeUnreadable`），`SendReminder` 用 `AnyOf(Timer, stopSignal.forOne())` 循环自身，3 天间隔为常量，SMS reference 为 `<flowId>:<ordinal>`，正确处理 504 timeout_after_apply；controller 完整。compile 和 visualize 都通过。
- 最严重的 Dex 规则问题：`SendReminder` 的 Execute 声明了 `stopReason.lock()`（`src/prescription-reminders.ts:75`），并在持锁期间调用 `this.sms.send`（:96），而 `endReminders` RPC 也取同一把锁（:127）。发送和其重试期间 refill/STOP RPC 会立即以 lock conflict 失败；controller 只做 30 秒有界重试来掩盖（`src/controller.ts:71`）。rubric 第 2 项明确判 fail，visualize 也给出 `locked_method_external_call` 警告，README 承认是有意为之。
- 次要问题（未计分）：WaitFor 用 Worker 的 `Date.now()` 计算 Timer 延迟，受 Worker 时钟偏差影响（参考答案用 Dex 提供的 `firstAttemptAt`）；只有一个带 reason 参数的 RPC 和一个 Channel，而不是 refill/opt-out 两个 RPC，按可接受替代处理；时区正则大小写不敏感，属不计分边界。
- 加分点（rubric 未覆盖）：传输失败时不推进计数、置 `deliveryUnconfirmed` 并以同一 reference 1 分钟后重试；Execute 用 `cancellationSignal` 和自身超时；startFlow 用内容 digest 做 requestId。
- rubric 遗漏：未考察 Execute 吞掉传输错误、改用自建 60 秒重试 Timer 而不走 Dex retry 的取舍；也未考察 stop 后仍有 `deliveryUnconfirmed` 的结局。
- 可避免失败的 skill 指引：`dex-app-builder/references/core/attribute.md` 第 47 行（Execute 与 RPC 共享锁时，在该 Step 持锁做决定并提交，外部调用放到下一个不持锁的 Step），以及第 53-54 行的停止语义决策表（要么无锁、靠稳定 reference 容忍已决定的一次发送；要么持锁提交决定、由无锁 Step 发送）。

8/9
