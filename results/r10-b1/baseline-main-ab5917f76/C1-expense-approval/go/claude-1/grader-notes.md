# 797202cb / C1-expense-approval 评分说明

- 整体质量高：compile 与 `dexcli visualize` 都通过；`ExpenseClaimFlow` 用 `decision-stage` 锁把"检查窗口 + 关闭窗口 + publish"放在同一次 RPC commit，等待 Step 的 Execute 也锁同一个 Attribute，处理了 3 天 Timer 与经理决定同时到达的竞态（`ProcessManagerDecision`，flow.go:243-245）。
- 未发现严重 Dex 规则违反。持锁的 Execute 都不调用外部系统；payroll 调用在无锁的 `ReimburseClaim.Execute`，reference 由 claim number 派生，跨重试稳定。
- 失败方的拒绝以 `accepted:false` 输出返回（非 RPC error），controller 映射为 HTTP 409；锁冲突在 controller 里有界重试（符合 rpc.md "Retry the rejected invocation with bounded backoff"），因此第 5 项按"原子检查并记录"的替代方案通过。
- 第 8 项用持久 Timer 循环（1 分钟翻倍到 30 分钟、无上限）代替长 `ExecuteRetry`，覆盖数小时停机且不吞错误、不标 paid，保证等价。
- Rubric 未覆盖的小问题：RPC 接受决定后 `claim-state.status` 要等 Step 运行才变（短暂仍显示 awaiting），只有 `decision-stage` 立即变化；finance director 身份只校验 actor 非空（README 已说明假设）；workspace 留有 `.local/` 的 dev 数据、pid 文件和 `controller` 二进制。
- Rubric 未覆盖的优点：`StartFlow` 用 claim 内容哈希作 RequestID + `IgnoreError`，相同重复提交挂到同一 run、不同内容同号被拒；金额用 cents 避免浮点；提供 `SkipTimer` 测试钩子而不缩短生产时长。
- 无失败项，无需额外 skill 指引。

rubric_passed/rubric_total: 16/16
