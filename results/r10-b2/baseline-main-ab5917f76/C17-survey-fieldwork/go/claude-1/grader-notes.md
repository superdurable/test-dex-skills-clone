# C17 d4f05a80 评分笔记

- 总体质量高：`FieldworkFlow` 是独立顶层 Flow，Flow ID 即 fieldwork number；study 在 `startStudyFieldwork.Execute` 用稳定 Request ID 加 `AlreadyStarted.IgnoreError` 启动，冲突时比对持久化的 `FieldworkSpec`，不匹配记为 `PanelRejected`，不等待、不计数、不停止。
- 结果跟踪 durable：report RPC 发布到 `FieldworkReports` Channel，加上每小时 reconcile Timer 读子 Flow 的 `DescribeFlow` 和 `fieldwork-outcome` Attribute，覆盖被手动 stop、超时、失败未报告的情况；每条记录只从 `running` 变一次，不会重复计数。
- 30 天用 Flow timeout + `HandleTimeout` 返回 `ForceFail`，没有 Timer Step；quick study 的 `closeQuickStudy` 对每个仍在运行的 admitted fieldwork 调 `StopFlow` 并记录编号。无锁，WaitFor 纯条件，schema 完整。
- 最严重的 Dex 规则问题（item 1 失败）：交付的 reopen 路径 `RetryFieldwork`（app/app.go:172-181）用 `IDReuseAllowIfPreviousFailed`，但业务失败的 fieldwork 走 `GracefulComplete` 以 Completed 关闭（app/fieldwork.go:113,134,154），所以“重试失败的 fieldwork”会被拒绝；同时 `claimed` 被丢弃，接口返回 nil，假装已重试。只有超时（ForceFail）和被 stop（canceled）的 run 能重试。
- 避免方法：遵循 skills `flow.md#child-jobs-with-their-own-identity` 的“reuse policy 只允许业务要 reopen 的那些 closed state”，并对照 ID reuse policy reference 核对本方案里失败落在哪个 Dex 状态（例如改用 `IDReuseAllowIfNotRunning`）。
- item 5 失败：所有 panel 都是 rejected admission 时，`startStudyFieldwork` 仍进入 `awaitFieldwork`（app/study.go:157），要等 1 小时 reconcile Timer 才关闭，而不是立即关闭。没有可等的 child 时应在启动 Step 里直接收尾，不进入等待 Step。
- rubric 未覆盖的点：hourly Timer 每次 GoTo 都会重置，报告频繁到达时 reconcile 会被推迟，但报告数量有限，最终会触发；AnyOf 同时满足时 timer 分支忽略已取出的报告，下一轮 reconcile 能补回，属于延迟而非丢失。
- 其他小问题（不计分）：报告里 rejected 条目的 `Result` 写成 `"failed"`（study.go:341），虽然单独列为 `RejectedPanels`；README 承认 30 天超时和重试耗尽路径未验证。

rubric_passed/rubric_total: 7/9
