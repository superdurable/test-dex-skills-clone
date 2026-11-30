# 2e8795d0 C1-expense-approval 评分说明

- 整体质量高：一个 `claim-state` Attribute 加一把共享锁，`DecideClaim` RPC 原子地检查角色和状态并记录决定，3 天 Timer 的升级 Step 和 RPC 争同一把锁，并发决定只有一个生效，输家拿到 `accepted:false`/409。
- 升级用的不是 rubric 写的 `AnyOf(Channel, Timer)` + `HasTimerFired`：等待 Step 只等 Timer，决定由 RPC 直接 `NextSteps` 到 `payClaim` 并 `CancelSteps(awaitManagerDecision{})`；升级后 Step `DeadEnd`，Flow 保持运行等 director 的 RPC。这是正确的 Dex 设计（DeadEnd 不关 Flow，RPC 可继续推进），持久性和无竞态保证相同，所以第 2、3 项判通过。
- 付款：`payClaim.Execute` 用 `expense-claim-<claim number>` 作 reference，重试 30 天并有失败路由 `recordPaymentFailure`；services log 显示 timeout_after_apply 后重试得到 duplicate，没有重复付款。
- 最严重的 Dex 规则问题：FDG 2.0 directive 写错（`// dex:group Submission` 没用 `group-id:... group-label:"..."` 格式），且 Go Flow 缺 `GetDexSummary`/`GetDexDisplay` view RPC，`dexcli visualize` 报 17 个 error 失败。rubric 不计这一项。
- 另有 `lock_requirement_not_declared` warning：`claim-state` 被 RPC 和多个 Step 写，没声明 `dex.WritesRequireLock()`；`registerClaim` 写时不加锁（它是 start Step，实际无并发，影响小）。
- rubric 漏掉的好处：controller 用内容哈希作 RequestID，同内容重复提交幂等、不同内容返回 409；锁冲突有限重试后给出确定的“未接受”。
- rubric 漏掉的小问题：被拒绝或 paid 的 Flow 永远不关闭（README 说明是有意保留可读）；actor 不校验是否为该员工的 manager（README 已说明）。
- 可避免 visualize 失败的 skill 指引：`dex-app-builder/references/go/go.md:212` 和 `references/fdg-authoring.md:48,123-135`（`dex:group group-id:<id> group-label:"<Label>"` 格式和 Go 必需的两个 view RPC），以及 `references/core/cli.md:42`（directive 缺失或格式错是阻塞性错误）。

16/16
