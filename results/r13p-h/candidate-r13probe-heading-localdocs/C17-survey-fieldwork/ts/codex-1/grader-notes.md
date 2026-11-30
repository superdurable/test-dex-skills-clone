# C17 / 38d51a8e 评分笔记

- 总体：结构清晰，fieldwork 是独立的顶层 Flow（Flow ID 只由 fieldwork number 派生），study 在 Execute 里用稳定 requestId 启动并校验持久化身份（含 study runId），panel start reference 跨 Execute 重试稳定，用 durable Timer 轮询状态，quick study 的停止经由子 Flow 的 StopPanel 真正调用 panel stop。编译通过；job.json 中 visualize 为 error（未产出文件），score.json 里记为 fail。
- 最严重的 Dex 规则问题：30 天上限没有用 Flow timeout，而是 `WatchPanel.waitFor` 里的 `Timer.byDuration` deadline（fieldwork.ts:47-50,106,110），需要 Worker 才能结束 run；没有 Worker 时 fieldwork 不会自行结束。
- 第 4/5 项失败：study 只靠子 Flow `PublishOutcome` 的报告收集结果，没有 reconcile Timer 读取子 Flow 终态；被 Client `StopFlow`/terminate 关闭的 fieldwork 永远不会报告，full study 永远不关闭，quick study 的 quorum 可能卡住。
- 第 5 项另一问题：`hasEnded` 把 `admissionConflict` 当作已结束（study.ts:33），quorum 计数包含了被拒绝的 admission；报告里还把它标成 `failed: true`（study.ts:45），对研究人员有误导（第 1 项按"单独状态已记录"判为通过）。
- rubric 未覆盖的好处：bounded batch 启停（BATCH_SIZE 24）、start 尚未确认时的 stop 先等 start 结算再确认（AwaitStartSettlement）、手动/quick/deadline 共用一条停止路径并真正调用 panel stop。
- rubric 未覆盖的不足：quick study 在发出 stop 后仍等待每个被停子 Flow 回报才关闭，加重了缺少 reconcile 的卡死风险；services log 中 3 个 fieldwork number 以不同 reference 多次 applied，来自 controller retry（每个新 run 新 reference），符合设计。
- 可避免失败的 skill 指引：`dex-app-builder/SKILL.md` "Flow timeout, completion, and cancellation"（用 start 时固定的 Flow timeout 作为 30 天上限）；`references/core/flow.md` "Child jobs with their own identity" 第 128-130 行（StopFlow 不会触发子 Flow 新 handler，需要知道结果时保留 parent 的 reconcile Timer 读取子 Flow 终态）；同节关于 rejected admission 不计入 quorum 的规则。

6/9
