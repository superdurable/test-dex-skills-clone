# 0f07e2d4 / C1-expense-approval 评分笔记

- 总体质量：高。Flow 结构清晰（RegisterClaim -> AwaitManager -> AwaitFinanceDirector -> ReimburseClaim），单个 JSON Attribute `claim-state` 保存全部可见状态；transactional RPC 加 `claimState.lock()` 做原子的"检查并记录"，失败方得到 lock conflict 或 `review_closed`，controller 返回 409。
- 付款在 Step Execute 中，reference 用 `context.flowId`（由 claim number 派生）；24h executeRetry 后 `ExecuteFailure.proceedTo(PayrollCooldown)` 冷却 60s 再回到付款，能覆盖长时间宕机且不吞错误。
- start 用内容哈希作 `requestId` + `ignoreAlreadyStarted` + `IdReusePolicy.DISALLOW`，重复提交返回已有 run，同号不同内容返回 409，处理得当。
- 最严重的 Dex 规则问题：无硬性违规。较弱的一点是 AwaitManager 的 WaitFor 用 `Date.now()` 计算剩余 Timer 时长（截止时间锚定 `flowStartedAt`）；skill 允许"读时间计算 schedule"，但写成固定 3 天 Timer 更简单。
- RPC 还用 `Date.now() >= managerDeadline` 拒绝过期的经理决定（skill 允许与已存截止时间比较）；副作用是截止时间到 Timer 实际触发之间的短窗口里，经理和财务总监都会被拒，需要重试。
- `dexcli visualize` 报 `unreachable_step`（PayrollCooldown 只经 executeFailure 到达），属于 analyzer 未识别 failure route，不影响正确性。
- rubric 未覆盖的优点：actor 身份校验（`not_authorized`）、HTTP 层金额按 cents 精确解析、FlowClosing 后仍给出明确的 `review_closed`。
- rubric 未覆盖的不足：3 天时长不可配置，测试无法缩短（rubric 不强制）；AwaitManager 的 executeRetry 只有 3 次/30s，失败会让 Flow 失败，但 Execute 是纯本地逻辑，风险很低。
- 若遵循 SKILL.md:269 "Deadlines that trigger work are durable Timers" 直接用固定时长 Timer，可省去 WaitFor 里的时钟计算。

16/16
