# a910bcd0 / C9-refill-reminders 评分笔记

- 总体质量：较高。单 Flow 每处方，`WaitForReminder` 用 `AnyOf(stopSignal.forOne(), Timer)`，`SendReminder` 在 Execute 中调用真实 SMS 服务，reference 由 `sha256(flowId)` 加提醒序号构成，超时失败走 `WaitToRetry` 用同一 reference 重试；services-summary 无重复生效。
- 不可读时间走 rubric 允许的替代设计（先在 Execute 解析再立即发送），`timeStatus: "unreadable"` 可读；时区解析用 `Temporal.ZonedDateTime.from`，确定且不依赖 Worker 本地时区。
- 最严重的 Dex 规则问题：所有结束路径都返回 `deadEnd()`（`src/reminder-flow.ts:134,160,199`），controller 还用 `timeoutMs: 0` 启动，Flow 永远不会 complete，每个处方都留下一个永久运行的 run。skill `core/step.md` 写明：Flow 应在最后一个分支结束时关闭就用 completing decision（`GracefulComplete`），不能永远等待的 Flow 需要 Flow timeout。README 用"防止 retention 过期后重启"来辩护，但代价是 run 无限累积。
- 次要问题：WaitFor 用 Worker 时钟 `Date.now()` 计算 Timer delay，而不是 Dex 提供的 `context` 时间（参考答案用 firstAttemptAt）；Worker 时钟偏差会让首次提醒提前或推迟，rubric 未扣分。
- 次要问题：用一个 RPC `endReminders(reason)` 加一个 Channel 代替两个 RPC，属于等价设计；Execute 用原子写入的 `ending` Attribute 代替显式检查 Timer 结果，保证等价，但偏离 skill "先检查哪个 Condition 赢" 的写法。
- rubric 未覆盖：SMS 永久失败时每 5 秒无限重试（`retryDelayMs`），没有上限或告警；`dexcli visualize` 客观结果为 error，未能产出图。
- 若遵循 skill `core/step.md` "Step decisions" 一节（结束分支用 `GracefulComplete`、需要时设 Flow timeout），第 2 项可通过。
- 得分：8/9
