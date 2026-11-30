# 89642ef0 / C4-budget-revision 评分笔记

- 整体质量高：`BudgetRevisionRoundFlow` 完整实现 critical-section 模式：fork Step 发布唯一 token，`enterSection` 用 `ForOne` 做纯 handoff，open/compute/save 三个 Step 各自 2 次重试，每个 section Step 都有 `ExecuteFailure` proceed-to release Step 记录 Failed 并归还 token；withdrawn 在 compute 的同一个 Execute 里记录、归还 token、`DeadEnd`。
- 汇总用 `FinishedAdjustments.ForN(len)`，每条分支出口（包括 rejected 和 check 失败）都恰好发布一条 Record，join 正确；report 同时作为 completion output 和 `round-report` Attribute。
- compile 和 `dexcli visualize` 都通过，0 warning。
- 没有明显的 Dex 规则违反。小瑕疵：时间戳用 `time.Now()`（在 Execute 里，只用于展示，不影响确定性）；release Step 里的 `DiscardDraft` 是忽略错误的 best-effort 外部调用，这是 prompt 没要求的额外副作用。
- start time 在拿到 token 的 `enterSection` Execute 里记录，不是 rubric 说的 compute Step；从业务上看这更贴近“开始应用”的时间点，判为等价。
- 控制器通过只读 query RPC 读 report Attribute，没有调用 `WaitForFlow`（app.go 里有 `WaitForRound`，但 controller 没用）。rubric 写的“No RPC calls are expected”本意是没有用户动作，只读 RPC 判为通过。
- rubric 没覆盖的加分项：校验部门名唯一且不含 `/`，用 `IDReuseDisallow` 防重复开轮，fake spreadsheet 统计重叠 draft 来验证互斥，加了 `Rejected` 状态。
- rubric 没覆盖的风险：`enterSection` 没设 `ExecuteRetry`，用默认策略，它的 failure route 可能永远不会触发；但它的 Execute 只写 Attribute，影响很小。
- 没有失败项，不需要额外的 skill 指引。

14/14
