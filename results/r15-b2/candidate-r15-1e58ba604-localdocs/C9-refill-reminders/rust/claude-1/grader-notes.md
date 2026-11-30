# 2fbd5cfa / C9-refill-reminders 评分笔记

- 整体质量：较好。一个 Flow 对应一张处方，`AwaitReminderTime` 用 `AnyOf(Timer, END_SIGNAL)` 等待，Execute 和 `EndReminders` RPC 共用 `ended-by` lock 做发送决定，`SendReminder` 不持锁调用 SMS，reference 为 `flow_id:run_id:reminder-N`，服务日志证实超时后重试被网关按重复丢弃。
- 最严重的 Dex 规则问题：`flow.rs:182` 用 `SendReminder::marker()` 临时构造的实例作为 `go_to` 目标，`dexcli visualize` 报 `dynamic_step_target`，`SendReminder`、`RecordSendFailure` 在 FDG 中不可达（违反 fdg-authoring.md “Resolvable targets / Static fields”）。运行时按 Step type 路由仍可用，但 Dex Web 的图是断的。
- 次要问题：WaitFor 和 Execute 用 Worker 时钟 `SystemTime::now()` 计算 Timer 时长和是否到期（flow.rs:163,178），而不是 `first_attempt_at()` 这类 Dex 提供的时间；Worker 与 Server 时钟偏差会直接影响提醒时间。
- 次要问题：后续提醒按原始 3 天网格对齐（due += 3d），Worker 长时间离线超过 3 天后会连续补发多条提醒，相隔几秒，不符合“每 3 天一条”的业务语义。rubric 不要求漂移补偿，所以没有覆盖这一点。
- 次要问题：`SendReminder` 通过注入的 Client 读取自己 Flow 的 `ended-by`（flow.rs:218-221）。这是 skill 说明过的行为，读到的是最新提交的状态，但 skill 建议通常通过 Context 读取自己的 Flow。
- 设计选择：退订和续药合成一个带 reason 的 RPC 和一个 Channel，等价于 rubric 允许的“一个 Channel 加原因负载”；DST 跳过的时刻被向后平移，而不是判为 unreadable，这一点不计分。
- 好的做法（rubric 未覆盖）：发送失败 1 小时后走 `RecordSendFailure` 记录并继续；`ended-by` 先到先得；控制器对 lock conflict 做退避重试，对已结束的 Flow 正常返回。
- rubric 的盲区：没有检查 FDG 能否解析（visualize 失败不扣分），也没有检查时间来源（Worker 时钟还是 Dex 时间）和离线后的补发行为。
- 可避免的指导：遵循 fdg-authoring.md 的 Resolvable targets，用已注册实例或只带 Step type 的引用作为目标；遵循 step.md Context 一节，用 `first_attempt_at()` 计算 Timer。

9/9
