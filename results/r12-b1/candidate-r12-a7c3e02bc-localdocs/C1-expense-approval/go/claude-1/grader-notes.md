# 5c1dd635 / C1-expense-approval 评分说明

- 整体质量高：单个 `ExpenseClaimFlow`，金额分支、3 天 `AnyOf(Channel, Timer)` 升级、财务总监无期限等待、统一付款 Step、拒绝直接结束，结构清晰；compile 和 visualize 均通过。
- 决策准入用 `DecisionWindow` Attribute + 事务 RPC 加锁：校验角色、发布 Channel、关闭窗口在一次提交里完成；败者得到 `Accepted=false` 加原因（skill rpc.md 认可返回 `false` 式拒绝），controller 映射为 HTTP 409，满足「必须告知」。
- 亮点：Timer 与经理决策同时到达的竞争处理到位——`awaitManagerDecision` 的 Execute 持同一把锁，Timer 胜出时先查 `ManagerDecisions.Size`，已被接受的经理决策走 `takeLateManagerDecision`，不会丢失或被覆盖（rubric 未覆盖此点）。
- 付款：引用由 claim number 派生，重试 24h TotalDuration 加失败路由到 `recordPaymentStalled`，再由 `RetryPayment` 人工重启同一引用，超出 rubric 要求。
- 启动：基于 claim 内容哈希的 RequestID + `IgnoreError` + `IDReuseDisallow`，同一 claim 重复提交幂等，不同内容复用编号返回 409，处理正确。
- 最严重的 Dex 规则问题：无实质违规。小瑕疵：visualize 报 2 个 `lock_requirement_not_declared` warning（`status`、`decision-window` 多处写入未声明锁要求），逻辑上由窗口协议串行化，但未用 `dex.WritesRequireAttributeLock` 显式声明；`awaitManagerDecision` 的 `ExecuteRetry` 仅 3 次 / 1 分钟且无失败路由，持续的瞬时错误会让 Flow 失败而非升级。
- rubric 遗漏：未检查 Timer/决策竞争下已接受决策是否会被升级覆盖（本方案做对）；未检查 lock 声明 warning。
- 若遵循 skill 中「声明 Attribute 写锁要求」的 visualize 诊断指引，可消除上述 warning。

rubric: 16/16
