# d929fab2 / C1-expense-approval 评分说明

- 总体质量高：业务流程完整，SubmitClaim 按金额分流，AwaitManagerDecision 用 `Wait.anyOf(Channel.forOne, Timer 3 天)`，升级后 AwaitFinanceDirectorDecision 只等决定；`decideClaim` 锁 `status`、核对当前角色并原子写 `decision_recorded`，输家得到 `accepted:false`，controller 转成 409。
- 支付在 `PayClaim.execute` 调用提供的 payroll 服务，reference 为 `expense-claim-<claimNumber>`，重试 14 天并有 `RecordPaymentFailure` 失败路由；services-log 显示 timeout_after_apply 和 unavailable 之后同一 reference 只付了一次（duplicate），无重复付款。
- 最严重的 Dex 规则问题：`dexcli visualize` 失败（不计分）。harness 记为 error，因为 workspace 依赖 `typescript@^7`（无 JS API）且没有 node_modules；我用可信的 typescript 5.9.3 重跑（输出只写到 stdout），`valid:false`，8 个阻塞诊断：`hidden_dex_decision`（RPC 通过 `reject(...)` 辅助函数返回、两个 Execute 通过 `applyDecision(...)` 返回）和 `dynamic_class`（PayClaim 调用构造注入的函数字段 `this.pay`）。
- 对应 skill 指引：dex-app-builder SKILL.md 要求 "return analyzer-visible decisions from Execute ... fix every `dexcli visualize` error diagnostic before handoff"；照做就会把决策直接写在 Execute/RPC 的 return 里，并把 payroll 客户端改成类方法或可证明的字段。
- 用 `Execute` 内的 status 检查代替 `hasTimerFired`：在同一锁下判断，结果等价（Timer 与决定并发时决定优先），按等价机制通过。
- 中间状态 `decision_recorded` 由 controller 映射成 approved/rejected，Attributes 本身在 Execute 提交前不是最终值；可接受。
- rubric 没覆盖的：visualize 失败不进分；controller 的 `skip-manager-deadline` 测试钩子是额外内容；`ignoreAlreadyStarted: true` 让同号不同内容的重复提交也返回 201（`FlowAlreadyStartedError` 分支是死代码），rubric 允许。
- 失败项：无。

16/16
