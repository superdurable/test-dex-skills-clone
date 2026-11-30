# cc065d57 / C1-expense-approval 评分说明

- 整体质量较高。审批 RPC 和两个等待 Step 的 Execute 都用 `claimState` lock，在锁内检查并关闭决策窗口。payroll 调用在 `reimburse.Execute` 里，reference 由 claim number 派生，稳定不变。重试策略是 24h `TotalDuration`，失败后走 `waitToRetryPayroll` 的 Timer 循环，能覆盖持续数小时的宕机。services log 里没有重复扣款，也没有一个 key 发过多个 reference。controller 通过 `StartFlow`、`InvokeRPCWithOptions`、`GetAttributes` 调用 Dex，用法都正确。
- 最严重的 Dex 规则问题：金额阈值判断（`claim.Amount > 50_000`）不在 Flow 里。它在客户端 `Service.Submit` → `initialState`（model.go:122），结果作为初始 Attribute 写入。Flow 只按客户端给的 status 和 deadline 分支（flow.go:100,119）。所以别的 client 直接用 `approved` 初始状态启动，就能绕过审批。业务策略应由流程自己执行，这一条在 item 1 判 fail。
- 时钟使用（记录，不扣分）：deadline 由 controller 在提交时用 `time.Now()` 算出，存进 Attribute，不是 Dex 的 `FlowStartedAt`。`reviewClaim.WaitFor` 用 `time.Until(deadline)` 算 Timer 时长，SDK 会向上取整到秒。`SubmitDecision` 也用 `time.Now()` 和这个 deadline 比较，判断窗口是否已关。这符合 skill 里 "hard cutoff 由 RPC 比较 Flow 存的 deadline" 的写法，结果等价。代价是 deadline 依赖 controller 和 Worker 的时钟一致，有时钟偏差时会漂移。
- `Service.Get` 也用 `State.At(time.Now())` 推算状态：Timer 的 Execute 还没跑时，读者就已经看到 `awaiting_finance_director`。这是有意的设计，不算本地副本。
- rubric 没覆盖、做得好的地方：decision 带 `actor` 身份校验（只有被指派的人能决策）；用 `Idempotency-Key` 派生 RPC `RequestID`；校验 payroll 回执里的 reference。
- rubric 没覆盖、做得不好的地方：`dexcli visualize` 报 `lock_requirement_not_declared` 警告，Attribute 定义上没声明 `dex.WritesRequireLock()`。rejected 和 paid 用 `DeadEnd` 结束，Flow 一直不关闭；README 说明这是为了让 claim 一直可读。Flow input 为 nil，claim 数据完全放在初始 Attribute 里。
- 如果遵循 skill 的 control-structures "Close a reply window" 模式，并把策略判断放进 start Step 的 Execute（从 Attribute 或 Flow input 读金额，再分支），item 1 就能通过。deadline 也可以改为基于 `ctx.FlowStartedAt()` 计算（primitives.md 里 "Use it, not `time.Now()`"），消除对 controller 时钟的依赖。

rubric_passed/rubric_total = 15/16
