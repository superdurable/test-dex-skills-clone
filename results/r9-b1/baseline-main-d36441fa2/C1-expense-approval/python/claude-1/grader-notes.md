# de29f1d0 / C1-expense-approval 评分笔记

- 整体质量高：一个 Flow 按 claim 建模，`SubmitClaim` 分流，`AwaitManagerDecision` 用 `AnyOf(Channel, 3 天 Timer)`，主任阶段只等 Channel；`OPEN_STAGE` 锁 + transactional RPC 实现"只算一个决定、失败方被告知"，基本照搬 skill 的 reply window 模式（含 `TakeLateManagerDecision` 处理 Timer 赢后已提交的迟到决定）。
- 支付在 `ReimburseClaim.execute`，reference 为 `claim-<number>`，失败走 15 分钟 durable Timer 无限重试，覆盖数小时宕机且不会误标已付。
- Controller 用 `start_flow`（稳定 request_id + `ignore_already_started` + `FlowAlreadyStartedError`）、`invoke_rpc`、`get_attributes`，符合 skill 的 Python 示例。
- 最严重的 Dex 规则问题（rubric 未覆盖，均属次要）：持锁的 `AwaitManagerDecision` 没有给 Execute 设置短的 retry 预算（core/patterns.md reply window 规则要求显式 total duration / attempt / timeout），出错时会长期占锁，所有决定 RPC 都拿到 lock conflict。
- 次要：`ReimburseClaim` 用 `except Exception` 捕获所有异常并无限重试，会把本地 bug 变成永久重试循环（core/error-handling.md "Prefer not to catch a language's broad ... base"）；应只捕获 payroll 的超时/不可用错误，其余交给默认 Execute retry 或 failure route。
- 次要：拒绝以 `DecisionReceipt(accepted=False)` 返回而非错误，调用方可见，可接受。`SubmitClaim` 无锁写 `OPEN_STAGE`（visualize 警告），但此时 RPC 只会读到空值并拒绝，不构成竞态。
- rubric 遗漏：未检查持锁 Execute 的 retry 预算与宽泛异常捕获；主任身份不校验（README 已说明假设）。
- 若遵循 core/patterns.md "Give the locked Execute an explicit short retry budget" 与 core/error-handling.md 捕获具体错误的指导，上述次要问题都可避免。

16/16
