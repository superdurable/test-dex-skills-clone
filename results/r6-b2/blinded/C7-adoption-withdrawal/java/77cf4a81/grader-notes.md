# C7-adoption-withdrawal / 77cf4a81 评分笔记

- 总体：质量较高。编译和 `dexcli visualize` 都通过（只有 4 个 `start_input_unresolved` warning）。`HomeVisitFlow` 是独立的顶层 Flow，由 Step 通过 Client 用稳定 ID `visit-<n>` 加 requestId 启动，结果通过 locked RPC 加 Channel 回报。21 天上限用 durable Timer 加 `withCancelingSteps` 实现，Polling 符合 skill 的长 Execute 加 heartbeat 模式，Client 通过构造函数注入 late-bound provider。
- 最严重的问题（第 5 项失败）：所有状态转换都放在带 `lockAttributes = {STATUS}` 的 RPC 里，规则是先 commit 的赢（README 明确写了 "a withdrawal that commits first wins"）。如果 counselor 决定或 FAIL 的 visit 结果比撤回早一点 commit，而且两者都发生在 `AwaitProgress` observe 之前，`withdrawApplication` 会直接返回 `NO_CHANGE`。按 rubric 对“同一时刻”的定义，赢的是另一方，不满足“撤回优先”的业务要求。
- 这样设计的好处：每个调用方都拿到真实的答复，不会出现“已接受”但被吞掉的消息，有些 reviewer 可能认可这种语义。但 skill 的 cancel-case 要求 “List the cancel condition first ... a pending cancel is never swallowed by a normal completion”，撤回优先应该体现在 wait 上，而不是在 RPC 入口拒绝撤回。
- rubric 没覆盖的优点：提供了合作方直接启动、查看、停止和重试 visit 的入口，partner 启动同样受 21 天限制。`StartHomeVisit` 持有 status lock，保证撤回后不会再派访视员。
- rubric 没覆盖的小问题：(1) visit 已结束、但 `ReportVisitOutcome` 还在执行时撤回，`stopFlow` 会成功，`stoppedVisitNumber` 记录的是实际已经结束的 visit；(2) `StartHomeVisit` 在重试 backoff 期间一直持有锁，controller 对撤回只重试 8 次，可能以 lock conflict 失败；(3) 引入了 PASS/FAIL 之外的第三种结果 `NO_RESULT`，算作 declined，README 里已说明。
- 怎样避免第 5 项失败：照 skill `patterns.md` 的 “Cancel with child Flows” 做，即 decision RPC 和 visit 结果只 publish 到 Channel，由等待中的 Step 在 Execute 里先检查 withdrawal 再定结果，而不是在 locked RPC 里提前确定终态。
- rubric_passed/rubric_total: 13/14
