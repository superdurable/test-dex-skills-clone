# fd04e3f4 (C1-expense-approval, Go) 评分说明

- 整体质量高：`ExpenseClaimFlow` 用 `RecordClaim` 按金额分流（`<= 50_000` cents），`AwaitManager` 用 `AnyOf(ForOne, Timer)` 等 72h（以 `ctx.FlowStartedAt()` 为起点），`AwaitFinanceDirector` 只等 Channel；`ReimburseClaim` 在 Execute 里以 `ctx.FlowID()` 为 payroll reference，24h 重试后经 `WaitForPayrollRecovery` 循环，覆盖长时间宕机。
- 并发决策：`SubmitDecision` 是 transactional RPC 并锁 `stateRecord`，先检查再写入 Decision 和 Publish，后来者得到 `Accepted=false`；controller 遇 `RPCLockConflictError` 退避重试，CLI 以 exit 3 告知拒绝。没有发现严重 Dex 规则违反。
- 较弱处（不扣分）：拒绝通过 `Accepted=false` 输出而非 RPC error 返回，依赖 controller/CLI 转成错误；`stateRecord.Status` 付款后仍是 `approved`，`paid` 由 controller 依据 `payment-number` Attribute 推导，直接读 Attribute 的人看不到 `paid`。
- RPC 和 controller 用 worker 墙钟与已存 deadline 比较来判断升级（skill 允许"比较时钟与已存 deadline 校验请求"），但跨机器时钟偏差会让升级前后边界略有模糊；`AwaitManager.WaitFor` 用 `time.Until(deadline)` 计算 Timer 时长，属于"计算 schedule"，可接受。
- `AwaitManager` 的 `ExecuteRetry` 只有 3 次/30s 且无失败路由，若 Attribute 读写短暂失败会让 Flow 失败；rubric 未覆盖此点。
- rubric 未覆盖的优点：`StartFlow` 用 payload 哈希做 `RequestID` 区分重复提交与冲突提交；决策带 `RequestID` 支持同一决策的幂等重试；controller 有简单的查看权限检查。
- 72h 时长写死为常量，测试无法覆盖配置；rubric 只要求生产默认值为 3 天，因此不扣分。若遵循 skill 中"deadline 是可在测试中跳过的 durable Timer"的说明即可。
- 16/16
