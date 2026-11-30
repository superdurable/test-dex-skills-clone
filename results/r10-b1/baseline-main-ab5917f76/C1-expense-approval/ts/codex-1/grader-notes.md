# d4cb281b / C1-expense-approval 评分说明

- 整体质量高：一个 Flow 覆盖金额分支、Timer 与 Channel 的 AnyOf 升级、finance director 无期限等待，还有统一的 ReimburseClaim。`submitDecision` 锁住 `claimState`，在同一个事务里检查、记录并发布，所以并发时只有一个决定生效，输掉的一方会收到 `already_decided`。payroll 的 reference 用 `context.flowId`，重试 24h 之后进入 5 分钟的 Timer 循环。controller 用 requestId 加 `ignoreAlreadyStarted` 处理重复提交。
- 最严重的问题（第 10 项失败）：初始状态 `approved`/`pending_manager` 和 manager 截止时间，是 controller 在 `startFlow` 时用 `initialClaimState(claim, Date.now())` 算好再用 InitialAttribute 写入的（src/controller.ts:28）。应用金额阈值的 `RouteExpenseClaim` 自己不写状态，所以业务判断在客户端和 Step 里各做一遍。如果 controller 和 Worker 的代码版本不一致，就可能出现路由和状态对不上的情况：比如 ReimburseClaim 看到状态不是 approved 就抛错，然后无限重试。
- 截止时间用墙上时钟：deadline 取自 controller 的时钟，RPC（`effectiveState(stored, Date.now())`）和 WaitFor 用 Worker 的时钟重算剩余时间。时钟偏差会让 3 天的截止时间提前或推后。正常情况下结果和新建 3 天 Timer 一样，第 14 项按通过计，这里记一笔。skills step.md 建议用 Flow run 的 start time，而不是墙上时钟。
- `getClaim` 在 controller 里用本地时钟推导 `pending_finance_director`（src/controller.ts:78）。在 Timer 的 Execute 还没写入之前，这个推导结果和 Attribute 不一致。
- rubric 没覆盖的：带锁的 `AwaitManagerDecision.execute` 没有设置显式的短重试预算（skills patterns.md「Close a reply window with an Attribute lock」要求 short retry budget）。它不调用外部系统，所以风险低。
- rubric 没覆盖的（优点）：用 decisionId 做幂等重放（`isReplay`）；Flow 关闭后，controller 会读取保留的 Attribute 来分辨 already_decided 和 claim_not_found。
- 能避免失败的 skill 指引：状态 Attribute 由造成这次变化的 Step 或 RPC 来写（第 10 项）；截止时间用 Timer(3 days)，或者以 Flow start time 为锚，并以带锁 Execute 关窗为准（patterns.md Decision with Deadline / reply window），不在 RPC 里用墙上时钟判断。

rubric_passed/rubric_total: 15/16
