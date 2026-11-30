# C17 af3ddf19 评分说明

- 整体质量：较好。FieldworkFlow 是独立的 top-level Flow，Flow ID 即 fieldwork number；study 用 unlocked Step 通过 Client 启动、Channel 报告加 reconcile Timer（`describeFlow` + `fieldworkOutcome`）记录终态；30 天 Flow timeout 覆盖所有启动入口；quick study 到 quorum 后在 unlocked Step 里 `stopFlow` 剩余 fieldwork 再关闭。compile 与 visualize 均通过（仅 `start_input_unresolved` 警告）。
- 最严重的 Dex 规则问题：admission 身份规则未遵守。Request ID 是 `start-<fieldworkNumber>`（`fieldwork-flow.ts:154`），没有绑定完整请求，且 `Controller.startFieldwork` 直接启动用的也是同一个默认值，于是别的团队对同一编号的 run 会被 `ignoreAlreadyStarted` 静默接管，study 不做业务身份校验就跟踪它。
- 第二个问题：被拒绝的 admission 记成 `state: "failed"`（`study-flow.ts:127-131`），不是独立状态；并且它被放进 `known`，quick study 的 quorum 会把它算进去（`study-flow.ts:182`），阈值也不是 `min(ceil(n/2), admitted)`。item 1 与 item 5 因此失败。
- rubric 未覆盖的点（好）：StopRunningFieldworks 在已关闭时回读终态，区分 ended 和 stopped；controller 的 retry 用新 Request ID 和 `ALLOW_IF_PREVIOUS_FAILED`，会拒绝活跃 run。
- rubric 未覆盖的点（弱）：StartFieldworks 在一个 Execute 里批量启动最多 500 个 fieldwork，任何一个非已启动错误都会让整个 Step 重试（重复启动是幂等的，所以安全，但粒度粗）；study 直接按报告记录结果，没有等子 Flow 真正终止；fieldwork number 用面板序号而不是 panel ID 推导。
- 若遵循 skill 指引即可避免的失败：`dex-app-builder/references/core/flow.md` 的 "Child jobs with their own identity" 写明 Request ID 要 "from the complete request"，已启动时先读已有 run 的业务身份，匹配才 claim，否则 "record a rejected admission ... never waits for, counts, or stops; it is its own state, never ended or failed"。照做就能通过 item 1 和 item 5。

rubric_passed/rubric_total: 7/9
