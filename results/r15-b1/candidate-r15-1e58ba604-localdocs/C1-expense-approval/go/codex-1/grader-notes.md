# 2d37378a C1-expense-approval 评分说明

- 整体质量高：编译和 `dexcli visualize` 都通过；调用了提供的 payroll 服务（`claims/payroll.go`），reference 固定为 Flow ID，日志里每个 claim 只有一个 reference，没有重复入账。
- 设计和参考答案不同：没有用 Channel + `AnyOf`，而是让 `DecideClaim` RPC 和 `escalateToFinance.Execute` 共用 `review` 的 Attribute lock，RPC 用 `NextSteps`/`CancelingSteps` 直接推进或取消 Step；升级后 `DeadEnd`，Flow 保持 open，等 RPC 推进。这符合 skill 的 "close a reply window with an Attribute lock" 模式，第 2、3、5 项算通过。
- 最严重的 Dex 规则问题：业务状态不完全由 Flow 掌握。`initialReview`（`model.go:127`）在 controller 里重复了 500 USD 阈值，算出初始状态和 3 天 deadline，作为初始 Attribute 写入；"paid" 不写进状态，只在 controller 里根据 payment number 推出来（`client.go:88`）。第 10 项因此不通过。
- 时钟使用（记录，不扣分）：deadline 按 controller 提交时的本地时钟算出后存进 Attribute；`escalateToFinance.WaitFor` 用 `time.Until(deadline)` 计算 Timer，绝对截止时间不变，结果等价，但锚点是 controller 本地时钟而不是 `ctx.FlowStartedAt()`，两台机器的时钟偏差会影响截止时间。RPC 用 `time.Now()` 和存好的 deadline 比较，是 skill 认可的硬截止做法。
- rubric 没覆盖、做得好的地方：校验 actor 身份（manager 和 director 的 ID）、读权限检查、StartFlow 的 RequestID 哈希加 `IgnoreError` 区分相同和不同内容的重复提交、RPC 的 Idempotency-Key、金额用整数分。
- rubric 没覆盖、做得不好的地方：payroll 失败用 GoTo 自循环加 30s Timer 无限重试，不区分永久错误（比如 4xx），也没有失败路线；长时间停机会产生大量 Step execution，比默认的 Execute 重试策略更啰嗦。
- 避免失败的 skill 指引：`references/core/client.md` 的 "The Flow owns decisions and status"（"When an initial status depends on those rules, compute it in the first Step"）；按这条做，就应该在 `routeClaim` 里写初始状态和 deadline（用 `ctx.FlowStartedAt()` 作锚点），并在 `reimburseClaim` 里把状态设为 paid。

15/16
