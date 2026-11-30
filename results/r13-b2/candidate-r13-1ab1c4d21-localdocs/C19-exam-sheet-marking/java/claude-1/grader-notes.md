# 8b78d735 / C19-exam-sheet-marking 评分笔记

- 总体：Java 实现整体扎实。`SessionFlow` 用 10 个 `WorkerLoop` 限流，`GradingFlow` 作为 top-level Flow（Flow ID = grading number），用两个 Channel 应对 1,000 条 pending 上限，`FinishSheet` 在加锁后用 `forceCompleteIfChannelsEmpty` 结束。评分调用有后台 heartbeat，timeout 和 retry 都有界。services log 显示 246 次 ok，没有重复 apply。
- 最严重的 Dex 规则问题：首个 Step `OpenSession` 没有声明 `session-counts` 锁，也不读这个计数器，直接写成 `(n,0,0,0)`（`SessionFlow.java:114-120`）。controller 允许空 batch 启动（`MarkingController.java:43`）。后果有三个：在首个 Step 之前被接收的 sheet 不进计数，2,000 上限和 waiting-a 的 1,000 上限都会被突破；空 batch 时直接 `gracefulComplete`，那张 sheet 丢失；计数变成负数后 session 永远不会结束。
- 对应的 skill 指引：`parallel.md#short-lived-parent` 要求首个 Step 和改计数的 Step 用同一把锁，intake 在首个 Step 排好 start batch 之后才打开，在此之前的 RPC 一律拒绝。照做就能避免 item 2 和 item 4 的失败。
- 另一处偏离 skill：skill 说准入 RPC 检查 Channel size，不要另外维护 waiting 计数器（long-lived parent 一节）。本方案用加锁计数器代替，本身等价，但正是这个计数器在 start 窗口被覆盖。
- DI 问题：`SessionFlow.bindClient`（`SessionFlow.java:42`）在构造之后注入 Client（setter + volatile Supplier）。这违反了 java.md 中"通过 Flow 构造函数注入依赖"的要求，rubric 没有覆盖这一点。
- 等待 grading 的方式：在 `GradeSheet` 的 Execute 内用 `waitForFlow` 长轮询加 heartbeat，最长占用一个 Worker slot 约 1 小时。由于 retry 可以幂等重入，这种做法可接受。不如 skill 推荐的 report RPC + Channel 或 Timer reconcile 轻量。
- `RecoverSheet` 在 Execute 重试耗尽后把 sheet 计为 failed 并释放 slot，此时子 Flow 可能还在运行。由于子 Flow 的 Flow timeout（8h）短于重试总时长（12h），实际风险很小。
- 其他：visualize 对 `FinishSheet` 报出 `locked_method_external_call`，那是 record accessor（`f.graded()`），属于误报。Java HTTP 调用设置了 70 分钟的 client timeout，符合建议。
- rubric 漏掉的点：好的一面是 sheet 去重 AttributeMap，以及 controller 对 lock conflict 的退避重试；坏的一面是上面提到的 post-construction 注入。

8/10
