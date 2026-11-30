# 80323f92 / C4-budget-revision 评分说明

- 整体质量高：一个 `BudgetRevisionRoundFlow`，`StartRound` 发布唯一 `turn` token 并 `go_to_many` 并发检查；`AcquireTurn` 用 `TURN.for_one()` 交接；open、compute、save 是三个独立 Step，各自 2 次重试并有 `ExecuteFailure` 路由到 `RecordFailed`。
- 所有出口（saved、failed、withdrawn）都经 `close_out` 按 `holds_turn` 发回 token，审批阶段失败不碰 token，计数 `DONE.for_n` 正确。
- 服务调用全部在 Execute 中，用 async httpx，method、heartbeat 超时都覆盖文档给出的时长（检查 5h，compute 10min），另设客户端超时。服务日志显示实际跑过：HR open 失败后重试成功，Ops obsolete 记为 withdrawn，Legal save 两次 503 后记为 failed，没有重复 apply。
- 最严重的 Dex 规则问题：无。
- 与参考答案不同但等价的地方：obsolete 先转到纯本地的 `RecordWithdrawn` 再记录、发回 token，没有在 compute 的同一个 Execute 里做；保证相同，判 pass。
- rubric 没覆盖的小问题：`AcquireTurn` 没有设 failure 路由（参考答案的 handoff 设了）。它的 Execute 只写本地 Attribute，实际不会失败；但如果按 skill 的 critical-section 模式给 section 内每个 Step 都配同一路由，会更稳。
- rubric 没覆盖的优点：开头校验部门名唯一、非空；空列表直接完成；提供只读 RPC `get_round_status` 查看进度。
- 控制器用 `wait_for_flow` 加只读 RPC 读报告，没有用 typed 完成输出，可以接受。

15/15
