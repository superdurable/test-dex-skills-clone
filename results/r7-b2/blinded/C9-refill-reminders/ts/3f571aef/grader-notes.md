# 3f571aef / C9-refill-reminders 评分笔记

- 总体质量高：一个 Flow 一张处方，PlanReminders 在 Execute 里解析时间（rubric 接受的替代设计），SendReminder 用 `anyOf(Timer, end-signal)` 自循环；SMS reference `<flowId>:reminder:<n>` 稳定；Attribute 全部声明；控制器覆盖 start、两个 RPC 和 getAttributes。compile 与 visualize 均 pass。
- 结束语义比参考答案更强：RPC 在 `ended-by` 锁下写入原因并 publish，Execute 持同一把锁先查 `ended-by` 再发送，堵住了"Timer 已赢但refill 或 STOP 先到"的窗口，属于 rubric 第 2 项明确接受的设计。
- 最严重的 Dex 规则问题：Execute 锁 `endedBy.lock()` 横跨 SMS 外部调用（8 s 超时、最多 5 次重试、retry total 约 210 s，锁在重试 backoff 期间一直持有），违反 skill "Locks cover short commits only"（SKILL.md:271、core/attribute.md:48、self-check.md:70）。网关变慢时 refill/STOP RPC 会持续 `RpcLockConflictError`，而控制器只重试约 4 s（controller.ts:117-124）就把错误抛给调用方。README 自认这是有意的例外，rubric 第 2 项也接受锁方案，所以不扣分，但这是真实的可用性缺陷。
- 次要：`timerDelayMs` 在 WaitFor 里用 Worker 时钟 `Date.now()`（reminder-flow.ts:59）计算延迟，参考答案用 Dex 提供的 `context.firstAttemptAt`；Worker 时钟偏差会直接影响首条提醒时间。rubric 只要求延迟到达解析时刻并容忍调度延迟，故通过。
- 次要：`SkipFailedReminder` 在发送彻底失败后跳过该条并计入 `failed-reminders`，网关超时但实际已送达时不会重复（换了 n），设计合理；漂移补偿（nextDueAfter 跳过错过的周期）超出要求但无害。
- rubric 未覆盖：锁跨外部调用的代价、RPC 冲突后控制器放弃重试的行为、WaitFor 读 Worker 时钟。若遵循 skill "do the long work unlocked, then commit in a short locked Step"（例如发送前用短锁 Step 确认未结束，或接受 rubric 的简化方案不加锁），以及 typescript/primitives.md 关于使用 Dex 提供时间而非 `Date.now()` 的指引，可以避免这两点。
- 9/9
