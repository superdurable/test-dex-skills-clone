# C19 评分说明（run 5a1e9225）

- 总体质量：较高。会话是一个 `MarkingSessionFlow`，评分是独立的 `GradingFlow`，由 `LaunchGrading` 用 Client 以稳定 Flow ID 启动（rubric 允许的 top-level 方案）。`ScheduleGrading` 是单一调度 Step，最多同时 10 个，送卷 RPC 与调度 Step 共用 `sessionLock`，2,000 上限和关闭都是原子的。compile 和 visualize 都通过。
- 最严重的 Dex 规则偏离：关闭时没有用 `forceCompleteIfChannelsEmpty`，而是在代码里检查 Channel size 后 `gracefulComplete`（`session.ts:125-132`），违背 skill「Never check the Channel size in application code before completing」。这里因为 RPC 与 Execute 共用同一把锁（锁在 Execute 快照前获取），并且 `status: closed` 和完成在同一次提交，没有丢卷，所以按等价机制判第 5 项通过。但这个设计依赖每个写入方都声明同一把锁，比 skill 的原子判定脆弱。
- rubric 没覆盖的问题：`AwaitGrading` 每 30 秒用 Timer 唤醒，通过 Client 轮询子 Flow（`describeFlow`），评分最长 1 小时，这相当于 Timer 轮询；用 SubFlow 等待会更简单，而且天然持久。子 Flow 的 `ReportScore` 反向调用会话 RPC，增加了跨 Flow 耦合。会话没有 Flow timeout。
- 超出范围的复杂度：regrade dispatcher 复用 `MarkingSessionFlow` 类型、按两个 Channel 拆分队列，以及 `admittedSheets` 去重。这些 rubric 都不计分，但大幅增加了理解和维护成本。
- 调度 Step 每轮都持有 `sessionLock`，送卷高峰时 RPC 会更频繁地 lock conflict；controller 用有界退避重试（`controller.ts:110-130`），这个处理是合规的。
- 若遵循 skill 指引：按 `patterns.md#short-lived-parent` 用 10 个 worker Step 加 SubFlow，再加锁计数器和 `forceCompleteIfChannelsEmpty`，就能去掉 Timer 轮询、反向报告 RPC 和代码里的关闭检查。
9/9
