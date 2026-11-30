# 294226a8 / C1-expense-approval 评分说明

- 总体质量较高：一个 `ExpenseClaim` Flow，用带锁的 `decide` RPC 原子地检查并记录决定，审批规则、并发和角色校验都正确；payroll 调用放在 `ReimburseClaim.execute`，reference 取自 claim number，用 30 分钟重试加 `ReimbursementBackoff` Timer 循环来覆盖长时间宕机。服务日志里没有重复扣款，也没有多 reference。
- 最严重的 Dex 规则问题：自动审批阈值（`amountUsd <= 500`）在 controller 调用的 `initialClaimAttributes` 里算出（src/expense-claim.ts:57、src/controller.ts:133），Flow 只读调用方给的初始状态。流程本身不执行这条业务规则，其他启动方可以绕过；FDG 里也看不到金额分支（第 1 项失败）。
- 第 2、3 项没有用 rubric 点名的机制（没有 Channel，也没有 `AnyOf`）。经理阶段只等 Timer，决定由 RPC 取消 `ManagerDeadline`、再用 `nextSteps` 启动付款；升级后 Flow 用 `deadEnd` 保持打开，等待 RPC。两者共享 `claimState` 锁，保证相同，按第 2 条规则判为通过。
- 时钟使用（记录，不扣分）：`managerDeadline` 取 controller 本地时钟，不是 Dex 盖的 Flow start time；WaitFor 用 `deadline - Date.now()` 算 Timer，截止点不漂移，结果等价。RPC 的 `effectiveClaimState` 按 skill「Close a reply window」的 hard cutoff 用法比较时钟。controller 读取时也按时钟叠加 escalated 视图；直接用 `getAttributes` 读的人，在 Timer 的 Execute 提交前仍看到 `awaiting_manager`。
- rubric 漏掉的地方：好的一面，有 actor 身份校验、Idempotency-Key 转成 RPC requestId、lock conflict 有界重试；坏的一面，payroll 返回 4xx 时会无限循环重试，而且没有 Flow 级别的完成（paid 或 rejected 后 Flow 一直打开，README 说明这是有意的）。
- 客观结果：harness 记录的 `visualize: error` 是因为 workspace 没有 node_modules（`typescript_analyzer_failed`），属于环境问题。我用本机的 typescript 包只读重跑了一次，结果 valid，没有 diagnostics，所以记为 pass。compile 为 pass。
- 可以避免失败的 skill 指引：把业务分支写在 Flow 的早期 Step 里（Decision with Deadline 和 control-structures 中「Execute checks ... moves to one branch」的写法），不要在客户端算好初始状态再交给 Flow。
- 15/16
