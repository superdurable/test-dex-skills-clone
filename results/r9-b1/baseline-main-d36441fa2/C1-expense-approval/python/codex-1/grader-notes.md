# C1-expense-approval / 2a4c9393 评分说明

- 总体质量高：Python Flow 结构清楚（AssessClaim -> WaitForManager/WaitForFinance -> ReimburseClaim，失败路由到 WaitForPayroll 每小时续命），compile 与 `dexcli visualize` 均通过（1 个 `lock_requirement_not_declared` warning，skills 中该检查是可选项）。
- 决策并发：`record_decision` 为 transactional RPC，锁 `REVIEW`，检查后原子写入决定并 publish `DECIDED`；`WaitForManager.execute` 同锁并先看已提交的决定再看 Timer，基本符合 skill 的 "Close a reply window with an Attribute lock" 模式；败者得到 `accepted=False` 业务拒绝，controller 以 exit 1 告知。
- 付款：`ReimburseClaim.execute` 以 `context.flow_id`（由 claim number 派生）作为 payroll reference，30 天 retry + 失败路由循环，覆盖"宕机数小时"，无吞错。
- 最严重的 Dex 规则问题（item 14 失败）：`WaitForManager.wait_for` 用 `datetime.now()` 减 `flow_started_at` 计算剩余 Timer 时长（expense_claim.py:125），且 `Review.current_status()` 在 RPC 和 controller 里按 wall clock 判定是否已转给 finance director（:79-86, :227）。这违反 patterns.md "Never compute the remaining time from a stored timestamp and the clock"，并让截止边界依赖 Worker 时钟而不是 Timer/锁边界；实际效果因锁与状态检查仍保持一致，但属不必要的时钟决策。
- 遵循 skill 的 Decision with Deadline / reply window 写法（`Timer(3 days)` + 锁内 Execute 关窗口，业务截止点即 Execute 拿锁时刻）即可避免该问题。
- rubric 未覆盖的优点：controller 等 AssessClaim 完成再调 RPC、对 lock conflict 有限重试、按 decision_id 做 RPC 幂等、校验 actor 身份与读取权限、配置 3650 天 retention。
- rubric 未覆盖的缺点：`DECIDED` Channel 在 Timer 赢后可能残留未消费消息（无害）；`AssessClaim` 中 `input.validate()` 失败会按默认 retry 反复重试而非走失败路由（controller 已前置校验，影响小）；stored status 在 Timer Execute 前仍是 awaiting_manager，只靠客户端时钟换算展示。
- rubric_passed/rubric_total: 15/16
