# 4e414ba9 / C4-budget-revision 评分说明

- 整体质量高：`StartRound` 用 `go_to_many` 并行发起各部门的 `CheckApproval`，单一 `spreadsheet-token` Channel 实现临界区，`OpenDraft`/`ComputeFigures`/`SaveSheet` 各自 2 次重试并都路由到 `ReleaseFailed`，`BuildReport` 用 `DONE.for_n` 汇总后 `graceful_complete`，同时写 `round-report` Attribute。服务日志显示串行进入临界区、obsolete 与 save unavailable 两种失败路径都跑通，`applied_more_than_once` 为空。
- 最严重的 Dex 规则问题：`EnterSpreadsheet.wait_for` 里调用 `RECORDS.set(...)`（budget_round/flow.py:156）。SDK 允许 WaitFor 写 Attribute，但 dex-app-builder 的 backend-implementation.md 产品约束规定 WaitFor 中除 Step execution local value 外不做 provider 或 Dex mutation。rubric 第 12 项只检查外部系统，所以不扣分，但 reviewer 应要求把这个写入挪到 Execute。
- obsolete 分支没有在 `ComputeFigures` 的同一个 Execute 里释放 token，而是 `go_to(ReleaseWithdrawn)`。这一步只做本地 Dex 写入，保证等价，按替代方案给分；只是 token 多占一个 Step。
- 时间预算正确：check 5h、compute 10min 的 method/heartbeat timeout，异步 httpx 调用可以响应取消，也设了 client timeout；`total_duration=24h` 加 2 次尝试，有上界。
- rubric 没覆盖到的：`RecordNotApplied` 把未通过的审批记为 failed、开始/结束时间为空（合理）；重复部门名直接 `force_fail` 整轮，这是 README 写明的假设；`DEPARTMENTS`/`RECORDS` 让 controller 能看运行中的状态，这是加分点。`OpenDraft` 失败后草稿留着没清理，服务也没有丢弃 API，README 已说明。
- 照 skill 改进：遵守 backend-implementation.md 的“WaitFor 中无 Dex mutation”，把 "waiting" 状态的写入移到 `CheckApproval` 的 Execute（它 go_to `EnterSpreadsheet` 时写）即可。

15/15
