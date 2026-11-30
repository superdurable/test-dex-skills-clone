# 66d6507b / C1-expense-approval 评分说明

- 总体质量高：TypeScript 实现，compile 和 `dexcli visualize` 都通过。Flow 结构清晰：`RouteClaim` 路由，`AwaitManagerDecision`（AnyOf Channel + 3 天 Timer）、`AwaitFinanceDecision`（无 Timer），三条批准路径汇入同一个 `ReimburseClaim`，用 `context.flowId` 作 payroll reference。
- 并发决策：事务型 `decideClaim` RPC 锁 `claimStatus`，在同一个 commit 里检查状态、写入决策并 publish；输家拿到 `already_decided`（HTTP 409）。还用 `decisionId` 和 `requestId` 做了重试幂等，Flow 结束后 controller 也会从 Attributes 解析迟到的调用，比 rubric 要求的更完善。
- 最主要的 Dex 规则偏离：`AwaitManagerDecision.waitFor`（src/expense-claim.ts:88）用 `managerDeadline - Date.now()` 重新推算剩余时间来设 Timer，违背 skill「Never re-derive the remaining time from a stored timestamp: a fresh Timer is less code and skippable in tests」。这里 WaitFor 只在进入 Step 时运行，计算出的时长约等于 72h，业务上没有错，所以第 2 和第 14 项仍判通过；但直接写 `Timer.byDuration(managerWindowMs)` 更简单，也更符合 skill。
- 另一个隐患：RPC 用 Worker 时钟判断 `Date.now() < managerDeadline`，Timer 则按 Server 时间触发。两者在截止点附近有一小段时间里经理和财务总监都会被拒绝（状态仍是 `awaiting_manager`）。skill 允许用时钟和已存储的截止时间比较来校验请求，所以不扣分。
- `AwaitManagerDecision` 的 Execute retry 只有 5 次 / 30 秒，又抛出 "woke without a decision" 而没有 failure route；按目前的状态机走不到这个分支，只是防御代码。
- rubric 没覆盖的优点：payroll 超过 24h 不可用后经 `ResumePayroll` 无限循环重试；`executeDurability: "sync"`；`InitialAttribute` 在 start 时就写入 claim 详情；金额转成整数 cents。
- rubric 没覆盖的缺点：经理窗口没有配置项，测试只能靠跳过 Timer 来覆盖；状态不展示「当前应由谁决定」的具体人名，只给角色（rubric 也只要求角色）。
- 没有失败项。如果遵循 dex-app-builder SKILL.md 中「Deadlines that trigger work are durable Timers」那一条（用新的 Timer，不从存储的时间戳推算），就能消除上面的偏离。

rubric_passed/rubric_total: 17/17
