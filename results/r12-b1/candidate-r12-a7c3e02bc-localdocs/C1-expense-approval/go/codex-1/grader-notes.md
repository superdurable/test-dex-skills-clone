# 6705a401 / C1-expense-approval 评分笔记

- 总体质量高：单一 `ExpenseClaimFlow`，`classifyClaim` 按 50_000 美分（500 USD）用 `<=` 分支；`awaitManager` 用 `AnyOf(decisionRecorded.ForOne(), Timer)` 竞争 72h，`HasTimerFired` 后在同一 `claim-state` 锁下升级；`awaitRecordedDecision` 无 Timer。编译和 `dexcli visualize` 均通过。
- 并发决策：`RecordDecision` 是 transactional RPC，锁 `claim-state`，原子地检查 awaiting 状态并写 approved/rejected，后到者收到 `Accepted=false` + 原因（或 lock conflict 重试后得到原因），CLI 以 exit 2 告知。Timer 与已接受决策的竞争已处理（`state.Decision != nil` 时转到消费队列中信号的 Step）。
- 付款：`reimburseClaim` 不持 RPC 共享的锁，引用为 `ctx.FlowID()`（来自 claim number），24h retry 加 `retryReimbursement` 失败路由无限续期，`recordPayment` 写 `PaymentNumber` 并结束。
- 最严重的 Dex 规则问题：无。
- 时钟用法记录（不扣分）：`awaitManager.WaitFor` 用 `time.Until(due)` 计算 Timer，`due` 锚定 `ctx.FlowStartedAt()`，重算得到同一绝对截止时间，属于 result-equivalent；`RecordDecision` 用 `time.Now()` 对比存储的 `ManagerDue` 拒绝迟到的经理决策，skill 的 Fine 列表明确允许。
- 小瑕疵（rubric 未覆盖）：升级前存在一个短窗口（Worker 时钟已过 due、Timer 尚未提交升级）里经理和财务总监都会被拒绝，需重试；`awaitManager` 的 retry（5 次/1 分钟）无失败路由，但 Execute 只读写 Attribute，风险低；`retryReimbursement` 让付款永不失败，对"可能停机数小时"是合理选择，但没有人工介入出口。
- 起始：`StartFlow` 用 `IDReuseDisallow` + 由完整 claim 哈希得到的 RequestID + `IgnoreError`，与 skill "Start first" 规则一致；不同详情的重复提交会显式报错。
- rubric 未覆盖的优点：controller 对 lock conflict 做有界退避，Flow 关闭后通过 Attribute 读回确认同一决策是否已被接受（幂等回放）；Attribute 读取带访问者身份校验。
- 没有失败项，因此无需指出对应 skill 指引。

rubric_passed/rubric_total: 16/16
