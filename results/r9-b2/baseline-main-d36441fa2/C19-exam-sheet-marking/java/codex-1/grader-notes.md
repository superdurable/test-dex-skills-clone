# C19 f1462125 评分笔记

- 整体质量：较高。Java 编译和 `dexcli visualize` 均通过。设计为每个 session 一个 `MarkingSession` Flow，内部一个串行 dispatcher（`DispatchSheets`）加 `LaunchGrading`/`ObserveGrading`；grading 是顶层 `GradingJob` Flow（ID `session~sheet`），由 Step 通过 Client 启动。
- 结束规则没有用 `ForceCompleteIfChannelsEmpty`，而是 `submitSheet` RPC 和 dispatcher 共用 `counts` Attribute 锁，加 `ended` 标志：在同一个锁下算出 grading==0 且 waiting==0 才 `forceComplete`，RPC 看到 `ended` 就拒绝。保证相同（不丢 sheet），按评分规则 2 判通过。
- 2,000 上限用锁住的计数器实现，是硬上限，比参考答案（不加锁读 Channel size）更严格。外部调用（启动和查询其他 Flow）都放在不加锁的 Step 里，遵守了 "No external call under a lock that an RPC takes"。
- 最严重的 Dex 规则问题：`ObserveGrading` 每 1 秒用 Timer 加 `describeFlow` 轮询 grading Flow，单张 1 分钟到 1 小时，10 个并发时每个 session 每小时最多约 36,000 轮 Step，history 很重。skill 允许父 Flow 轮询子 Flow 的终止状态，但 "Flow boundaries" 提醒跨 Flow 的每次调用都会给两个 Flow 加 history。更好的做法是 child-jobs-with-their-own-identity 模式：子 Flow 用 RPC 回报，父 Flow 用较长的 reconcile Timer 兜底。`AwaitOriginalSession` 也每秒轮询原 session。
- 其他小问题：`GradingJob` 没设 Flow timeout（skill 伪代码要求 "Flow timeout = the job's limit"）；`ignoreAlreadyStarted` 后直接认领 run，没按存储的业务身份核对（skill 要求 already-started 时先核对再认领）；Client 通过 `AtomicReference` 在构造后才设置，接近构造后注入。
- 超出需求：自建 regrade 队列 Flow（`regrading-<session>`）、去重 AttributeMap、两条 Channel lane 交替（基于"每个 Channel 最多 1,000 条"的说法），复杂度明显高于需求，但没有破坏核心保证。
- rubric 没覆盖的：轮询频率和 history 成本；没提到子 Flow 的 Flow timeout；也没对锁住的硬上限（优点）加分。
- 9/9
