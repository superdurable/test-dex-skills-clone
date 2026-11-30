# 4c617cb3 / C4-budget-revision 评分说明

- 整体质量高：设计与参考答案同构。StartRound 在 fork 前发布唯一的 `editTurn` token，`GoToMany` 每个调整一个 `CheckApproval` 分支，外加 `FinishRound` 的 `outcomes.ForN(count)` join。
- 临界区为 `TakeEditTurn`(ForOne) -> `OpenDraft` -> `ComputeRevision` -> `SaveRevision`，每个 Step 都是 `MaximumAttempts: 2` 并 proceed-to `ReleaseFailedRevision`。obsolete 在 compute 同一个 Execute 里记 withdrawn、归还 token 并 `DeadEnd`。
- 报告写入 Attribute `report`，controller 用 `WaitForFlow` + `GetAttributes` 读取。run 自带的验证输出（`.local/verify.*/mixed-result.json`）显示各调整的应用区间互不重叠，余额按顺序串行累积。
- 最严重的 Dex 规则问题：无。
- 小问题（不扣分）：`TakeEditTurn` 没有显式 `ExecuteRetry`，它的 `ExecuteFailure` 路由在默认重试策略下可能永远不会触发，好在它的 Execute 不会失败。
- 小问题（不扣分）：controller 每次运行都在当前目录 `MkdirTemp(".", ".budget-cache-")`，workspace 里留下了 `.budget-cache-*` 残留；放到临时目录更好。
- 小问题（不扣分）：用 Flow 内 Attribute `balance` 充当“上一次保存后的预算”，fake save 是空操作。fake 场景下可以接受，但真实系统里预算应以 spreadsheet 服务为准。
- rubric 遗漏的优点：start 时校验部门名重复并 ForceFail；用 sha256 生成 RequestID 并设 `IDReuseDisallow`，保证重复提交幂等；`failureReason` 用 `ctx.RecoveryError` 把失败原因写进报告。
- rubric 遗漏：没有检查默认重试策略下 ExecuteFailure 路由能否真正触发（例如 handoff Step 没有 retry 上限）。
- 没有失败项，因此无需对应 skill 指引。
- 14/14
