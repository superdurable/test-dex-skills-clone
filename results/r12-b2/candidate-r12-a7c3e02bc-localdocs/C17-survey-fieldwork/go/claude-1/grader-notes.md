# C17 b9359f6f 评分说明

- 整体质量高：FieldworkFlow 是顶层 Flow，Flow ID 即 fieldwork 编号；study 在 Execute 里用稳定 Request ID + IgnoreError 启动，already-started 时按 Assignment Attribute 核对身份，不匹配记为独立的 `rejected` 状态；30 天用 Flow timeout + `HandleTimeout`（ForceFail）；study 用 durable Timer 循环做 reconcile 读子 Flow 终态，覆盖失败、超时和团队 StopFlow；quick study 达到 `min(ceil(n/2), admitted)` 后 `stopRemainingFieldwork` 逐个 StopFlow 并记录编号；报告同时存 Attribute 和完成输出。compile 和 visualize 都通过。
- 最严重的 Dex 规则问题：没有违规项。偏差风险是 study 首次启动子 Flow 也用 `IDReuseAllowIfPreviousFailed`（`fieldwork/fieldwork.go:121`，study 和团队共用 `fieldwork.Start`）。skill 写的是"rejecting reuse policy + ignore-already-started"。如果别的请求已经占用同一编号、且它的 run 已失败，study 会在这个编号下另开新 run 并认领，而不是记为 rejected admission。rubric 没覆盖这种情况，未扣分。
- rubric 没覆盖的缺陷：
  - `fieldwork.Stop` 先 Terminate 再由调用方 `ClosePanel`（`fieldwork.go:130-140`）。如果 ClosePanel 失败，Step 重试时 StopFlow 返回 not-active，转入 `reconcileAfterStop`，不再关 panel（`study/study.go:401-407`），外部 panel 可能继续付费。改用子 Flow 自己的 stop RPC 走清理 Step，或在重试路径上也调用 ClosePanel，就能避免。
  - `ReadAssignment` 出现瞬时错误、或子 Flow 还没写入 Assignment 时，一律记为 rejected（`study.go:271-277`），可能误拒。
  - admitted==0 时 study 走 ForceFail，不生成 report，只能从 States 看到拒绝明细。
  - 团队通过 controller 重试且不带 `Idempotency-Key` 时，默认 Request ID 与上次直接启动相同，会返回旧的失败 run，不会真正重试（`fieldwork.go:114-116`）。
- 做得好、rubric 没要求的：fan-out 用有界并发；`HandleTimeout` 和 failFieldwork 都会关 panel；Client 按 skill `go.md` 推荐的 late-bound provider 注入。
- 对应 skill 条目：上述 reuse policy 风险对应 SKILL.md 中 "Always catch a child's already-started error" 的 rejecting policy 要求；Terminate 后清理缺口对应 "A child may end without reporting"，以及通过子 Flow 自己的 Steps 结束 run 的做法。
- rubric_passed/rubric_total: 9/9
