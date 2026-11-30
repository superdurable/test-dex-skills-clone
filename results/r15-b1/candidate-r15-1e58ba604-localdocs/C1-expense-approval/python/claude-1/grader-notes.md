# 0ed13def / C1-expense-approval 评分说明

- 整体质量高：一个 `ExpenseClaimFlow`，`SubmitClaim`（`<= 500` 走自动批准）-> `AwaitManager`（`AnyOf` Channel + 3 天 Timer）-> `AwaitFinanceDirector`（只等 Channel）-> `PayReimbursement`。所有批准路径汇合到同一个付款 Step。
- 并发决策：`decide_claim` 锁 `claim-state`，检查 `awaiting` 后原子写入已决定状态并 publish；`AwaitManager.execute` 也持有同一把锁，所以升级和决策只有一个生效。controller 遇到 `RpcLockConflictError` 会重试，之后得到 "already been decided"，失败的一方能被告知。
- 等价机制：`AwaitManager.execute` 不调用 `has_timer_fired`，而是在锁内根据状态路由（状态仍是 PENDING_MANAGER 就说明 Timer 赢了）。保证相同，判为通过。
- 拒绝方式：拒绝时 RPC 返回 `accepted=False` 加 reason，而不是抛错；调用方能看到，prompt 要求的"被告知"已满足。
- 付款：reference `expense-claim-<claim_number>` 稳定；`RetryPolicy` 的 total_duration 是 30 天，足够覆盖几个小时的宕机。服务日志里 C-3 先 `timeout_after_apply`，再 `unavailable`，最后 `duplicate`，只付了一次；`applied_more_than_once` 为空。
- 没有严重的 Dex 规则违反。小问题：(1) visualize 报 `lock_requirement_not_declared`，因为 `SubmitClaim`/`PayReimbursement` 不加锁写 `claim-state`。按流程顺序这两次写不会和 RPC 的写冲突，但设计没有显式声明。(2) 如果 RPC 在 `SubmitClaim` 写入 Attribute 之前到达，`CLAIM.get` 返回 None，`state.awaiting` 会抛异常，调用方看到的是内部错误而不是明确的拒绝。
- rubric 没覆盖到的好的方面：只允许指定的 manager 本人决定（`request.actor != state.manager`）；升级时长放在 start input 里，测试可以缩短，生产默认仍是 3 天。
- rubric 没覆盖到的问题：所有状态集中在一个 `ClaimState` Attribute 里，每次写都要整体 replace，并发写全靠锁；`PayReimbursement` 设置了 `heartbeat_timeout` 但没有主动 heartbeat（HTTP 超时是 30s，影响不大）。
- 如果遵循 skills 里关于 Attribute 写锁声明（`writes_require_lock`）的指引，可以消除 visualize 警告。
- 16/16
