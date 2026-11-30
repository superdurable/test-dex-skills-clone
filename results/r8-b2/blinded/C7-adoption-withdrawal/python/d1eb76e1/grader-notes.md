# C7-adoption-withdrawal / d1eb76e1 评分笔记

- 总体：设计完整、偏重。HomeVisitFlow 是顶层 Flow（稳定 ID `home-visit-adoption-<n>`、21 天 Flow timeout），结果经 `receive_visit_result` RPC 写回 `VISIT_REPORT` Channel，属于 rubric 认可的替代方案；withdraw RPC 发 Channel，两处等待都含 withdrawal 且排在前面；`FinishWithdrawal` 在关闭前 StopFlow 并把 closing/not-found 视为已停止；compile 与 visualize 都通过。
- 最严重的 Dex 规则问题（第 6 项失败）：自创 1 秒“仲裁窗口”。`AwaitCounselor` 消费决定后，`ResolveApplication` 仍 `any_of(WITHDRAWAL, Timer 1s)`（adoption.py:137-150），此时 decide 已回 `True`，窗口内到达的 withdrawal 会推翻已接受的决定，违反“决定之后的 withdrawal 不改变任何结果”。
- 同类副作用：visit 结果（包括 failed）被消费后也要多等 1 秒，所有正常路径都多一个无业务意义的 Timer 轮次。
- rubric 未覆盖（偏负面）：`AwaitVisit` 每 5 分钟用 Timer 循环 `describe_flow` 对账，`CheckVisitService` 每 1 分钟轮询，21 天内最多产生约 6k / 30k 轮 history，偏重；visualize 报 `lock_requirement_not_declared`（APPLICATION 被 RPC 和两个 Step 写，未声明 writes_require_lock，实际按 withdrawal_requested 互斥，暂无丢更新）。
- rubric 未覆盖（偏正面）：有锁的 `ResolveApplication` 不做外部调用，StopFlow 放在无锁的下一 Step，符合“No external call under a lock that an RPC takes”；visit 启动带 request_id + ignore_already_started，幂等；Timer 分支先查 withdrawal 标志，符合 skill 对 Timer 先胜出时的要求。
- `stopped_visit_number` 只在 `wait_for_flow` 返回 CANCELED 时写入，记录的是 visit number（可映射到 Flow ID），满足第 9 项。
- 能避免失败的 skill 指引：`dex-app-builder/references/core/patterns.md` 的 Cancel with child Flows：“A cancel that arrives after the last decision was consumed ... cannot change the outcome”和“Once the decision is final, close without consuming the cancel Channel ... a late cancel would then override the decision”。按这两条，决定消费后应直接 `graceful_complete`，并列只靠 Channel 声明顺序解决，不需要时间窗口。

rubric_passed/rubric_total: 13/14
