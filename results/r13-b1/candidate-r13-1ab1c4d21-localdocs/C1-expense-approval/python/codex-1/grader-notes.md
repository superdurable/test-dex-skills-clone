# d9f91b8c 评分说明（C1-expense-approval，Python）

- 总体质量高：compile 和 `dexcli visualize` 通过；单 Flow `ExpenseClaimFlow`，调用真实 payroll 服务，services-summary 无同一业务键重复入账。
- 设计与 reference 不同但等价：不用 decision Channel + `AnyOf`，而是 `decide` RPC 在 `claim-state` 锁内校验并写入决定、直接 `StepMovement` 到 `ReimburseClaim` 并取消 `EscalateClaim`；`EscalateClaim` 只等 3 天 Timer，锁内仅在仍是 `awaiting_manager` 时升级。竞态由同一把锁和取消覆盖，判为通过。
- 时钟用法（记录，不扣分）：manager 截止时间由 controller 在提交时用本机时钟算出（`initial_state`，`expense_flow.py:85`）存入初始 Attribute，而不是 Dex 的 Flow start time；`EscalateClaim.wait_for` 用 Worker 时钟算 Timer 剩余时长，`decide` 用 Worker 时钟对比存储的截止时间（skill 的 hard cutoff 规则）。截止时间固定不漂移，结果等价，但跨机器时钟偏差会影响边界。
- 最严重的 Dex 规则问题：`claim-state` 被 RPC `decide` 和 `EscalateClaim` 写，虽都持锁但未声明 `writes_require_lock`，visualize 给出 `lock_requirement_not_declared` 警告。
- 其他小问题：500 USD 阈值在 controller（`initial_state`）和 `RouteClaim` 各写一遍；"paid" 不是状态值而是由支付号推出；`awaiting_finance_director` 在截止后到 Timer 触发前只由 `current_status` 的时钟计算体现，原始 Attribute 有短暂滞后。
- rubric 未覆盖的优点：`RouteClaim` 处理了决定先于 Step 到达的情况；payroll 12 小时重试窗口用完后经 `RetryPayroll` 无限续期；4xx 记录 `payroll-error` 不误标已付；RPC 和 start 都带 request ID 去重。
- rubric 未覆盖的缺点：截止时间锚定 controller 时钟（若遵循 skill 中 "Context 的 Flow start time" 规则，可在 Flow 内用 start time 加 3 天）；锁声明缺失（遵循 visualize 诊断或 skill 的锁声明指引即可避免）。
- 无失败项。

16/16
