# C19 4aa0b9ef 评分笔记

- 整体质量较高：编译和 `dexcli visualize` 通过；`MarkingSession` 用 Attribute 锁串行化准入 RPC、派发 Step 和完成 Step，10 并发上限、2,000 等待上限和"排空即结束"都成立，没有丢 sheet 的竞态。
- GradingJob 是顶层 Flow，由 `StartGrading` 通过 Client 用稳定 Flow ID 和 Request ID 启动，`ObserveGrading` 用 Timer 轮询终态，符合 skill 的 "Top-level child Flows" 模式；锁住的 Execute 里没有调用其他 Flow，遵守了 "No external call under a lock that an RPC takes"。
- 最严重的 Dex 规则问题：`submitSheet` RPC 不只是校验和 publish，还写 `counts`、`admitted`、`dispatchScheduled` 并返回 `StepMovement` 到 `DispatchSheets`（MarkingSession.java:85-91），即在 RPC 里维护一个独立的 waiting 计数和派发调度。结果正确，但违反 rubric 第 9 条和 skill 中 "Keep the RPC to validation and publishing" / "Do not keep a separate waiting counter"。
- 第 5、7 条用 Attribute 计数器 + 共享锁代替 `ForceCompleteIfChannelsEmpty` 和 Channel size 读，原子性等价，按替代机制判通过。
- rubric 未覆盖的问题：`ObserveGrading` 每 2 秒轮询一次，单张 sheet 最长 1 小时，即每张最多约 1,800 次 Step 执行，2,000+ 张会让 session 历史极大；skill 的父 Flow 等待更推荐 SubFlow Condition 或子 Flow 回报 RPC + 较长的对账 Timer。
- rubric 未覆盖的问题：把等待队列按奇偶拆成两个 Channel 以绕开单 Channel 1,000 条上限，增加了位置计算的耦合（计数与 Channel 内容一旦不一致 `evens.get` 会越界）；`StartGrading` 若永久失败会泄漏槽位，session 永不结束。
- rubric 未覆盖的加分项：sheet 级别幂等（`admitted` 去重）、失败计数、65 分钟 heartbeat timeout 与一小时评分匹配、regrade 队列按评分号复用 Flow ID 并等 session 结束后串行执行（超出需求但合理）。
- 若遵循 skill 的 "Short-lived parent" 骨架（固定 10 个 worker Step `ForOne` 消费 Channel、计数只由 Step 在锁下修改、`ForceCompleteIfChannelsEmpty` 收尾、RPC 只读 Channel size 并 publish），第 9 条即可通过，也不需要双 Channel 和 dispatchScheduled 标志。

8/9
