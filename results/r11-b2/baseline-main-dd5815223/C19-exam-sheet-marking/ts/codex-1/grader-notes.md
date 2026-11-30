# C19 e46bafac 评分笔记

- 整体质量高：会话用单个 `DispatchSheets` 调度 Step，持有 `sessionState` 锁（已评分、评分中、等待三个计数器和 FIFO 序号都在里面）。准入 RPC `submitSheet` 用同一把锁做加锁预留，等待上限 2,000 是硬上限；两个 Channel 交替发布，满足每个 Channel 1,000 条的限制。
- 结束规则没有用 `forceCompleteIfChannelsEmpty`，而是在同一把锁下用计数器 `waiting===0 && grading===0` 时 `gracefulComplete`。因为 RPC 和关闭共享锁，这个设计和原子判断提供相同保证（skills 的 locked reservation / Close a reply window with an Attribute lock 思路），按等价机制判通过。
- 评分任务是顶层 `GradingFlow`，用稳定 Flow ID 加 Request ID 启动；已启动时按 run ID 前后确认后再核对身份并认领；`AwaitGrading` 用 Timer 轮询 `describeFlow`，持久地等待，符合 flow.md 的 child jobs with their own identity。
- 最严重的 Dex 规则问题：启动子 Flow 时没有设 Flow timeout（flow.md: "Give every child its own Flow timeout"），`AwaitGrading` 的轮询循环也没有轮数上限或 watchdog（patterns.md Polling: "Bound the loop"）。如果 grading run 一直没有 Worker 接，名额就永远占着，会话也永远不结束。
- 次要问题：`AwaitGrading` 每 1 秒轮询一次，单张卷子最长一小时，最多约 3,600 次 Step 执行，乘以 10 个并发；用子 Flow 回报 RPC 加较长的 reconcile Timer 会便宜得多。
- 次要问题：身份不匹配的已启动 run 被记为 `failed`（`completions.publish(false)`），skill 要求记为 rejected，不算 ended 或 failed。
- 调度 Step 每次派发和每次完成都要拿锁，突发发送时 RPC 常遇 lock conflict；controller 有 12 秒有界退避，之后回 `retry_later busy`，rubric 允许。
- rubric 未覆盖：子 Flow 的 Flow timeout、轮询有界性、轮询频率成本，以及 regrade 协调 Flow（`regrade.<session>`，复用会话 Flow 定义）这种额外设计。
- 如果遵循 flow.md 的 "Give every child its own Flow timeout" 和 patterns.md Polling 的 bound 规则，上述主要缺陷都能避免。
- rubric_passed/rubric_total: 9/9
