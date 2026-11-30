# 88fd0250 C7-adoption-withdrawal 评分说明

- 总体质量高：两个 Flow 职责清楚，HomeVisitFlow 用 Flow ID 当 visit number，reference 为 `visit:<flowId>:<runId>`，Timer 轮询状态直到 pass/fail，partner 直接启动也用同一套 21 天 startOptions。
- 撤回没有用 Channel + `AnyOf`，而是 withdraw RPC 加 `application-status` 锁、记录 WITHDRAWN 并 `withCancelingSteps` 取消等待中的 Step、移动到 `Withdraw`；与 skill 的 "Stop a turn with canceling steps" 模式一致（无锁的 `AwaitVisit` + 有锁的 `RecordVisitResult`），按评分规则 2 作为等价机制通过第 3、5 项。
- 优先级采用 commit 顺序定义 (a)：decide、withdraw RPC 与 `RecordVisitResult` 共用同一锁，记录过的结果不会被覆盖；Javadoc 写明了这一定义。
- 停止 visit 用的是 visit Flow 自己的 `stopVisit` RPC（取消其 Step 并在服务端取消后完成），而不是 Client `StopFlow`；同时无条件调用服务端 cancellation，保证不派人上门，等价通过第 4 项。
- 没有发现严重的 Dex 规则违例。较小问题：Controller 没处理 `RpcLockConflictException`（锁等待超时会返回 500）；`StartHomeVisit` 用了 `ignoreAlreadyStarted(true)`，所以 `FlowAlreadyStartedException` 的归属检查基本是死代码；Flow timeout 设为 21 天 + 1 小时，主要靠 PollVisit 在 21 天时自行结束。
- 应用每 2–30 秒用 `describeFlow` 轮询一次 visit Flow，三周会积累大量 Step 历史；用 visit Flow 回调 RPC 或 SubFlow Condition 会更省。rubric 没有对这种轮询开销扣分。
- rubric 没有覆盖的好的一面：handleTimeout 和 21 天到期时都会在服务端取消，符合推荐；services-summary 显示没有重复 apply 或多 reference。
- 没有不通过的项，因此不需要指出哪条 skill 指引本可避免失败。
14/14
