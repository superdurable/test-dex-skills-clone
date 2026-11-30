# 9d78ff96 / C1-expense-approval 评分说明

- 整体质量高：TypeScript 实现 `ExpenseClaimFlow`，编译和 `dexcli visualize` 均通过；阈值分支、3 天 `Timer` 与 Channel 的 `Wait.anyOf`、无期限的 director 等待、共享 `decision-stage` 锁的决策 RPC、按 claim number 派生的 payroll reference，以及失败路由回环都正确。
- 竞态处理比参考答案更细：Timer 胜出时若锁内已看到 `decided`，进入 `TakeLateManagerDecision` 取走已被接纳的 manager 决策（依赖 AnyOf 非贪婪消费、Timer 胜出时 Channel 消息保留，符合 skill `core/step.md` 的规则）。
- 最严重的 Dex 规则问题：无。
- 与 rubric 字面差异：落败方得到的是 `accepted:false` + reason 的结构化结果而非异常；它在同一提交中原子地检查并记录 `decided`，调用方被明确告知，按「等价机制」判 pass。
- payroll 长时间宕机：6h `executeRetry` 后 `ExecuteFailure.proceedTo(WaitBeforePayrollRetry)` 等 1h 再回到 `Reimburse`，无限重试且 reference 不变，状态保持 `approved`，无吞错。
- rubric 未覆盖的优点：manager 身份校验（`not_authorized`）、`pending-decider` Attribute 直接回答「谁要决策」、controller 对 `RpcLockConflictError` 有限重试后返回 `already_decided`。
- rubric 未覆盖的小缺点：finance director 身份不做校验（README 已声明为假设）；3 天期限是常量，测试无法覆盖配置（rubric 只要求生产默认为 3 天）；RPC 接纳决策到 `ApplyDecision` 执行之间 `status` 仍显示 pending，短暂滞后。
- 无失败项，因此没有需要补充的 skill 指引；本解法与 skill 中 Decision with Deadline 模式（RPC 在与 Execute 共享的锁下记录已接纳的回复，Execute 检查哪个 Condition 触发）一致。

16/16
