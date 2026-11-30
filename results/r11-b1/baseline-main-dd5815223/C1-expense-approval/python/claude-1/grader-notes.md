# 3c6eeca9 / C1-expense-approval 评分说明

- 整体质量高：`expense_claims/flow.py` 用一个 Flow 覆盖自动审批、3 天 Timer 升级、无期限的 director 审批、唯一决策和幂等支付；controller 用 `start_flow` / `invoke_rpc` / `get_attributes`，compile 和 visualize 都通过。
- 并发设计和参考答案不同，但是正确：`submit_decision` 锁住 `admitted-decision` Attribute，在同一次提交里检查并写入；`AwaitManagerDecision.execute` 用 `execute_lock_attributes` 拿同一把锁，所以升级和接受决策串行执行。按 SDK 的 `Wait.any_of` 规则，Timer 和 Channel 同时就绪时 Timer 先被选中，消息不会被消费，`TakeAdmittedDecision` 能拿到截止前已接受的经理决策，不会卡住。
- 拒绝方式是返回 `DecisionReceipt(accepted=False, reason)`，不是抛错误。skills `rpc.md` 允许 transactional RPC 把拒绝作为返回值（例如 `false`），调用方能看到，所以 item 4/5 判为通过。
- 没有发现违反 Dex 规则的问题。小瑕疵（不计分）：RPC 接受决策后，`status` 要等 `Settle` Step 运行才变成 approved/rejected，中间短暂仍显示 pending_*（`admitted-decision` 已经记录了决策）；`heartbeat_timeout=90s` 大于 `execute_method_timeout=60s`，没有作用。
- 支付：24h retry 预算用完后进入 30 分钟 Timer，再回到同一个 `PayClaim`，reference 固定是 `expense-claim-<claim number>`，永远不会放弃，也不会重复付款。这样覆盖了 payroll 停机几小时的要求。
- controller 的重复提交处理比较细：用 claim 内容的 fingerprint 作为 `request_id`，同一份 claim 重复提交是幂等的，同一编号但内容不同会抛 `DuplicateClaimError`。
- rubric 没覆盖的优点：校验经理身份（`decider != claim.manager` 时拒绝）、遇到 `RpcLockConflictError` 有限次重试、用 `skip_timer` 测试升级而不是缩短生产时长。rubric 没覆盖的缺点：director 只靠调用方自报角色，没有身份校验（题目没有要求）。
- 没有不通过的项，不需要指出能避免失败的 skill 指引。
- 16/16
