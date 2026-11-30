# 70795ac7 / C1-expense-approval 评分说明

- 整体质量高：一个 `claim-state` Attribute 承载全部可见状态，所有写入方（`SubmitDecision` RPC 和 evaluateClaim、awaitManagerDecision、awaitFinanceDirectorDecision、recordPayment 的 Execute）都锁这个 Attribute。并发决定串行执行，输的一方拿到 `accepted=false`，controller 返回 409。
- 付款在 `payReimbursement.Execute` 中执行，reference 为 `expense-claim-<ClaimNumber>`，重试 30 天；services-log 显示 C3 在 timeout_after_apply 之后只出现 duplicate，没有重复付款。
- 升级逻辑用 `AnyOf(ForOne, Timer(72h))`，Execute 不调用 `HasTimerFired`，而是在锁内读状态判断（wake 只随已接受的决定一起发布），保证与 rubric 等价。生产默认值为 3 天，`ESCALATION_SECONDS` 只用于测试。
- Start 使用由内容派生的 RequestID 加 `AlreadyStarted.IgnoreError`（SDK v1.45.16 options.go:385：只有 RequestID 匹配时才返回已有 run），同号不同内容返回 409，处理正确。
- 最严重的 Dex 规则问题：`dexcli visualize` 失败，有 12 个 error。5 个 Step 都缺 `dex:group` 和 `dex:explanation` 指令，Flow 也缺 Go FDG 2.0 必需的 `GetDexSummary`/`GetDexDisplay` view RPC。rubric 不给这项打分。
- 次要问题：visualize 报 `lock_requirement_not_declared` warning，`claim-state` 的定义没有声明 `dex.WritesRequireLock()`。实际每个写入方都加了锁，只是缺少这条声明。
- rubric 没覆盖的方面。好的一面：经理决定校验 decider 必须是 claim 上指定的 manager，controller 对 lock conflict 做了有限重试。不足的一面：在 evaluateClaim 运行前就提交的决定，会被拒绝并返回提示 "claim is already submitted"，措辞含糊。
- 如果遵循 skills `dex-app-builder/SKILL.md:471`（handoff 前修复所有 `dexcli visualize` error 诊断）和 `references/fdg-authoring.md`、`references/go/go.md` 中关于 Go FDG 2.0 指令和 view RPC 的要求，就能避免 visualize 失败。
- 16/16
