# C7-adoption-withdrawal / f3cceb86 评分笔记

- 总体：结构完整，compile 和 visualize 都通过。HomeVisitFlow 是独立的顶层 Flow，用稳定的 Flow ID `HV-<application number>` 经 Client 启动，结果通过 RPC `record_visit_outcome` 写回 Channel（rubric 认可的替代设计）。withdraw/decide RPC、Attribute、controller 都齐全；`stop_flow` 对 closing、not found、not active 的处理正确。
- 最严重的 Dex 规则问题：21 天上限实际失效。`PollVisitResult` 在一次 Execute 里循环轮询最长约 22 天，并一直持有 `VISIT_OUTCOME` lock（锁会跨重试持有，到方法调用结束才释放）。`VisitDeadline.execute` 也要这把锁，只能排在后面，所以一直没有结果的 visit 要到 22 天以上才结束；visit Flow 也没有设 Flow timeout。这违反了 step.md "Retry snapshots and locks" 和 patterns.md "Do not hold Execute locks for the whole wait"。
- 第二个失败：counselor 阶段的平局由 RPC 拿锁的先后决定。`decide_application` 先提交时会直接写入最终 status，之后的 withdrawal 会被拒绝。决定还没被 Step 消费时到达的 withdrawal 也会输，同时到达时谁赢看谁先拿到锁；按 prompt，这种情况应该 withdrawal 赢。cancel-case 配方的做法是只在 RPC 里 publish，由 Step 按声明顺序（cancel 在前）来裁决。
- 不在 rubric 里的问题：visitor 在 visit Flow 的第一个 Step 就派出，之后再 stop 也拦不住 visitor 出发；status 由 RPC 而不是 Step 写成 approved/declined；父 Flow 另加了 22 天的 fallback Timer（在 canonical order 里排在 withdrawal 前面，但 Execute 会先检查 status，所以没有出错）；`DexGateway.bind` 在构造之后才注入 Client（和参考答案的 holder 做法类似，可以接受）。
- 不在 rubric 里的优点：支持合作救助站直接启动和停止 visit，Client start 带 request_id 并 ignore_already_started，visit 结果不对应或迟到时会被忽略；Execute 在拿锁后先检查 `STATUS == WITHDRAWN`，所以 visit 阶段 withdrawal 一定赢。
- 照哪条 skill 做能避免失败：第 8 项，按 cancel-case "Set a Flow timeout on every child" 给 visit 加 21 天 Flow timeout，并按 patterns.md 第 333 行不在长时间等待里持有 Execute lock。第 5 项，按 "List the cancel condition first in every wait" 让 Step 来裁决，不要在 RPC 里锁定最终结果。
- rubric_passed/rubric_total: 12/14
