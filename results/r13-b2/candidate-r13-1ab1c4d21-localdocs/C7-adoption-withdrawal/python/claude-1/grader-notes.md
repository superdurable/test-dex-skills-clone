# aa82e233 / C7-adoption-withdrawal 评分笔记

- 整体质量高：HomeVisitFlow 是独立的顶层 Flow（Flow ID = visit number），申请 Flow 通过 Client 用稳定 Flow ID 和 request_id 启动它；21 天 Flow timeout 加 `handle_timeout` 取消服务端预约；booking reference 为 `flow_id:run_id`，services-summary 没有重复 apply。
- 撤回优先级采用定义 (a)：`decide`、`withdraw` 两个 RPC 和两个等待 Step 的 Execute 共用 `STATUS_LOCK`，在同一 commit 里记录结果并 publish，README 写明了“先 commit 者胜”。外部调用（StartVisit、CloseApplication）都放在不持锁的 Step 里，符合 attribute.md 的锁与外部调用规则。
- 撤回时 CloseApplication 先 `stop_flow(GRACEFUL_COMPLETE)`（not found/closing 视为已停），再无条件调用 cancellation，最后写 `stopped-visit-number`，满足“不派访客”。
- 最严重的 Dex 规则问题：AwaitVisit 用 WaitFor Timer 自循环在 WaitFor 里轮询另一个 Flow（`get_attributes` + `describe_flow`，application.py:113-129），间隔最多 120s，21 天里可能有上万轮 Step execution。step.md 建议等子 Flow 用 SubFlow Condition，轮询外部状态放在 Execute；更好的做法是 SubFlow，或让访问 Flow 通过 RPC/Channel 回推结果。rubric 第 1、13 项允许这种做法，所以没有扣分。
- 次要问题：用 Channel `wake` 同时承载撤回和决定，靠 status 路由，不是独立的 withdrawal/decision Channel（等价，判为通过）；`dexcli visualize` 报 `lock_requirement_not_declared`，因为没有给 status/decline-reason 声明 `writes_require_lock`；ClientRef 是构造后再填入的 holder，和参考答案同一模式。
- rubric 没有覆盖的地方：partner 已为别的申请启动同一 visit number 时，申请会被 decline；但如果这时申请人撤回，`visit-to-stop` 仍会指向别人的 visit，存在误停的边界风险。另外 visit 已经结束但申请还没轮询到结果时撤回，`stopped-visit-number` 也会被写入，语义上不够精确。
- 可避免的问题：如果遵循 step.md “To wait on a child Flow, return a SubFlow Condition” 和 polling-and-timers.md “Poll from Execute”，就不会出现 WaitFor 轮询和高频历史增长；遵循 attribute.md 声明 `writes_require_lock`，就能消除 visualize 警告。

14/14
