整体质量高：HomeVisitFlow 是独立的 top-level Flow（visit-<n> 稳定 ID、21 天 timeout + HANDLER），结果通过 RPC 回到 Channel，另有 6 小时 reconcile Timer 兜底，并且处理了 Timer 赢下平局的情况；controller 覆盖 start、两个 RPC、Attribute 读取，还提供 visit team 的查看、停止和重试。
最严重的 Dex 规则问题：作出决定后用 `forceCompleteIfChannelsEmpty(..., withdrawals)` 关闭，决定之后才到的撤回会把结果改成 WITHDRAWN，违反了“决定之后撤回不改变任何东西”。
次要问题：StopFlow 没有把 `FlowClosingException` 当作已停止。
rubric 未覆盖：PollVisitResult 是一个最长 22 天、用 Thread.sleep 轮询的 Execute（用 Timer 驱动轮询更合适）；CloseWithdrawn 先调 visitService.cancelVisit 再 StopFlow，对“不派访员”是加分项。
失败原因分类：
- 第 4 项 agent-slip：SKILLS_DIR/dex-app-builder/references/core/patterns.md:661 写明 “Treat not found, not active, and closing from StopFlow as already stopped”（:646 的注释也这么写）；Java 的 primitives.md:447 只列出 stopFlow，没有示范这三种错误怎么处理，所以没有起到强化作用。
- 第 6 项 agent-slip：core/patterns.md:660 写明 “Do not close with ForceCompleteIfChannelsEmpty on it and fall back to a cancel path: a late cancel would then override the decision.”
rubric_passed/rubric_total = 12/14
