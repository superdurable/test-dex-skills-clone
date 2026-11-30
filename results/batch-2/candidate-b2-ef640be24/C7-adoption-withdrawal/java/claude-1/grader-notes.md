# 9ef5dc0c (Java) grader notes

- 整体质量高：visit 是独立 top-level Flow，Client 用稳定 visit ID 启动，WatchHomeVisit 用 Polling pattern（waitForFlow + heartbeat）把结果发到 visit-results Channel，撤回 Channel 在每个等待里排第一。
- StopFlow 处理了 not found / not active / closing 三种异常，并按 describeFlow 是否 CANCELED 决定是否写 stopped-visit-number，重试也正确。
- 21 天上限用 visit Flow 内部的 Timer + ForceComplete，时长是常量，没有参数化，符合 owner 规则。
- 没有严重的 Dex 规则违反。
- rubric 没覆盖的问题：AskVisitService 在一个长 Execute 里 Thread.sleep 轮询 22 天，WatchHomeVisit 的 executeRetry 只有 3 次、method timeout 23 天；Worker 崩溃后要等 heartbeat 超时才重试，符合 Polling pattern，但 retry total duration 没显式设置（step.md:154 要求长 Step 显式设置）。
- 没有失败项，所以没有原因分类。

rubric_passed/rubric_total: 14/14
