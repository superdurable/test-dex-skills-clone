# 1b0b9961 / C1-expense-approval 评分笔记

- 整体质量高：编译和 `dexcli visualize` 都通过；金额分支、3 天 `AnyOf(ForOne, Timer)` 升级、总监无期限等待、按角色和 `DecisionPhase` Attribute 拒绝错位决定，全部正确。
- 并发设计扎实：两个决定 RPC 都是 transactional 并锁 `DecisionPhase`，在同一事务里检查 phase、publish、置 `decided`；升级 Step 的 Execute 也持同一把锁，并用 `ManagerDecisions.Size(ctx) > 0` 处理"截止瞬间已提交的经理决定"（`takeLateManagerDecision`），没有竞态。
- 付款：payroll 调用在 `reimburseEmployee.Execute`，reference 由 claim number 派生；重试 3 天后走 `markPaymentNeedsAttention` -> `awaitPaymentRetry`，人工重试复用同一 reference，没有吞错误。
- 最严重的 Dex 规则问题：无实质违规。小问题是 `visualize` 报 `lock_requirement_not_declared`：`DecisionPhase` 的所有写入实际都持锁，但定义没有声明 `dex.WritesRequireLock()`，dexcli 无法证明。
- 次要瑕疵：决定被拒绝时 RPC 返回 `Accepted=false` 的正常输出而不是 Go error，由 controller 转成 HTTP 409，满足"必须被告知"；controller 的 `InvokeRPC` 没带 `RequestID`，丢响应后重试会让赢家看到 `already-decided`（rubric 未覆盖）。
- `awaitManagerDecision` 的 ExecuteRetry 只有 1 分钟且没有失败路由，Attribute 写入反复失败会让 Flow 失败；影响很小。
- rubric 未覆盖的加分项：controller 用 claim 内容哈希作 `RequestID`，同号不同内容返回冲突；校验经理身份等于 claim 里的 manager。
- 对应的 skill 指引：若遵循 SDK 的 Attribute 锁声明指引（`WritesRequireLock`），可消除 visualize 警告；RPC 重试幂等可参考 `RPCInvokeOptions.RequestID` 的说明。

rubric_passed/rubric_total = 16/16
