# 87ae29f5 (Java) grader notes

- 整体质量高：HomeVisitFlow 作为独立顶层 Flow（ID = HV-<application>），由 StartHomeVisit 在 execute 里用 Client 启动，结果通过 reportVisitOutcome RPC 写回 visit-reports Channel；另有 6 小时 reconcile Timer 兜底（visit 超时或被 visit team 停掉时不会丢结果）。
- withdraw/decide RPC 都持 `application-status` 锁并先检查状态：撤回与决定在 RPC 提交时串行化，撤回之后的决定被拒，决定之后的撤回 NO_CHANGE。每个 Step 的 execute 先查 status==WITHDRAWN，所以 Timer（canonical 顺序优先）赢了 AnyOf 也不会让撤回输掉。
- 撤回统一进 WithdrawApplication：stopFlow 处理 Closing/NotFound/NotActive，并只在确实停掉时写 stoppedVisitNumber。
- 21 天上限放在 HomeVisitFlow.startVisit 唯一入口（应用与 partner 路径共用），handleTimeout 写 TIMED_OUT 并 forceFail，常量未被测试缩短。
- 最严重的 Dex 问题（rubric 未覆盖）：CheckVisitWithService 在 execute 里 `Thread.sleep` 轮询最长 22 天（executeMethodTimeout = 21+1 天），应改用 Timer 等待再查；另外 `application-status` 带 AttributeIndex 但没写 `dex:indexed-attribute` 指令，导致 visualize 失败（objective，不计 rubric）。
- rubric 未覆盖的点：rubric 5 以 "同一次观察两条件都 ready" 定义平局，本方案用 RPC 锁把平局消除（决定提交后撤回即被拒），保证等价，判通过。
- 无失败项。
- 14/14
