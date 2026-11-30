# df6a1bbc / C1-expense-approval 评分笔记

- 总体质量高：`ExpenseClaimFlow` 用 `> 500` 分支、`AnyOf(ManagerDecisions.ForOne(), Timer(72h))` 升级、director 无 Timer 等待；`SubmitDecision` 锁 `decision-gate` Attribute，检查并原子地写 `*-decided` 后再 Publish，第二个决定得到 `Accepted=false`（controller 返回 409）。
- Timer 与已接受决定竞争时，`awaitManagerDecision.Execute` 持同一把锁，看到 `manager-decided` 就回到本 Step；SDK 文档说明 `AnyOf` 只消费被选中的 Channel，消息不会丢，设计正确。
- 付款在 `payClaim.Execute`，reference 为 `expense-claim-<claimNumber>`；24h 重试预算后经 `ProceedToOnExecuteFailure` 进入 15 分钟 Timer 再回到付款，覆盖数小时故障。services-log 显示 C4 的 timeout_after_apply 之后用同一 reference 重试得到 duplicate，没有重复付款。
- 没有严重的 Dex 规则违反。较小问题：`dexcli visualize` 报 `lock_requirement_not_declared`（`decision-gate` 在 `submitClaim` 里无锁写入，实际在 RPC 可接受决定之前，无害，但应声明 `dex.WritesRequireLock()` 或让写入都持锁）；以及 `unreachable_step`（`waitForPayroll` 只通过 `ExecuteFailure` 到达，analyzer 未识别，属分析器局限）。
- 拒绝决定用 RPC 输出 `Accepted=false` 而不是 error；rubric 第 5 项写的是 "losing caller gets an error"，这里调用方仍被明确告知且 controller 映射为 409，按业务等价判为通过。
- 状态全部放在一个 JSON 型 `claim-view` Attribute 里，读取走只读 RPC `GetClaim` 而非 `GetAttributes`；SDK v1.45.16 文档确认无锁只读 RPC 可在已结束的运行上执行，所以付款后仍可读。决定被 RPC 接受到 Step 处理之间，状态短暂仍显示 pending（README 已说明）。
- `approved` 状态在付款前很短暂；`payClaim` 设置了 `HeartbeatTimeout: 1m` 而不发心跳，付款调用只需数秒，无影响。
- rubric 未覆盖：manager 决定还校验 actor 等于 claim 的 manager（好）；director 角色无身份校验（README 声明的假设）。
- 若遵循 skill 中"声明 Attribute 写锁要求"的指引，可消除 visualize 的锁警告。

16/16
