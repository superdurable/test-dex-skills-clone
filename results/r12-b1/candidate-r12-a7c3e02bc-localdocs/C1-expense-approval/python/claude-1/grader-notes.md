# 74720f7a / C1-expense-approval 评分说明

- 总体质量高：Python 单 Flow，`ReceiveClaim` 按 `<= 500_00` 分流，`AwaitManagerDecision` 用 `Wait.any_of(DECISION_MADE.for_one(), Timer.by_duration(3 days))`，升级后 `AwaitFinanceDirectorDecision` 只等 Channel；三条批准路径都到 `ReimburseClaim`。compile 和 visualize 都通过。
- 并发决策：`decide_claim` 锁 `CLAIM`，检查 awaiting 状态与角色后写入决策并 publish；`AwaitManagerDecision.execute` 用同一把锁，所以 Timer 与决策同时到达时只有一个生效，输家拿到 `accepted=False` 的原因或 `RpcLockConflictError`（controller 重试后报告）。
- 第 2 项说明：Execute 没有调用 `has_timer_fired`，而是在同一把锁下按 status 推断 Timer 获胜；由于 RPC 写状态与 publish 是原子的，这个推断与参考设计的保证等价，判为通过。
- 付款：引用 `expense-<claim_number>` 稳定；`RetryPolicy` total_duration 24h、退避上限 15 分钟，耗尽后进入 `RecordPaymentFailure` -> `AwaitPaymentRetry`，不会把失败记成已付。
- controller：`start_flow` 以 claim number 作 Flow ID，配稳定 `request_id` + `ignore_already_started`，内容不同的重复提交抛 `ClaimNumberTakenError`；`with_attribute` 让状态在首个 Step 前可读，也避免 RPC 读到空 Attribute。
- 没有严重的 Dex 规则违反。小问题：visualize 报 `lock_requirement_not_declared`（`claim` 被 RPC 与多个 Step 写，未声明 writes_require_lock）；按状态门控实际不会丢更新，skill 只把该检查列为可选。
- 小问题：`retry_payment` RPC 不检查状态，提前调用会留下一条 retry 消息，日后付款失败时立即再试一次；因引用幂等，无重复付款。
- rubric 未覆盖的优点：额外校验 actor 是否为该员工的 manager / finance director；`decided_by_role` 和 `decided_by` 记录决策来源；提供 `skip_timer` 演示升级。
- rubric 未覆盖的不足：finance director ID 是 controller 常量；金额以 cents 存储，需要 controller 换算（换算正确）。
- 无失败项，因此无需指出对应 skill 指引；若要消除 visualize 警告，可按 verification-handoff 的 Declared lock requirements 声明锁要求。

rubric_passed/rubric_total: 16/16
