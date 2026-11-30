# 38c56bb3 (Python) grader notes

- 整体质量高：visit 是独立 top-level Flow，统一入口 start_home_visit 对应用和合作方都加 21 天 timeout；结果经 RPC 发回 Channel，撤回 Channel 排第一，RPC 和 Step 用 STATUS 锁串行化，status 阶段完整。
- 最严重的问题：visit 的 21 天上限没有真正结束 Flow。HANDLER 超时只启动 handler（server-zd step_commands.rs apply_flow_timeout），不取消运行中的 AwaitVisitResult；handler 返回 go_to，ReportVisitOutcome 再 graceful_complete，要等轮询 Step 结束（server-zd complete_gracefully_if_ready）。应用会被通知 timed_out 并 declined，但 visit Flow 仍在运行。
- rubric 没覆盖：用 Action + required_permission 做 Dex Web 动作，设计周到。
- 失败项原因：
  - item 4: `agent-slip`，skills patterns.md:593 明确要求把 closing 当作已停止；app.py:70 只 catch FlowNotActiveOrNotFoundError（重试后会收敛，但规则没遵守）。
  - item 8: `skill-gap`，flow.md:112-121 "Timeout handler" 和 patterns.md:427-433 "Graceful timeout" 都没说明 handler 不取消运行中的 Step，返回 GracefulComplete/GoTo 时 Flow 要等它们结束；Developer reference（python start-flow-options）也只写了队列中的 Step。本批 3 个 run 犯同样错误。

rubric_passed/rubric_total: 12/14
