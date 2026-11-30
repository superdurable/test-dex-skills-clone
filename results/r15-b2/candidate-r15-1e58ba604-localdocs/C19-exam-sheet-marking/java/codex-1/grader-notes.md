# 076bbf8f / C19-exam-sheet-marking 评分笔记

- 总体：质量高，设计与参考不同但等价。等待队列和 in-progress 计数都放在 Attribute（`queue`、`progress`）里，RPC `admit`、`Dispatch`、`SettleGrade` 都持同一个 `progress` 锁，所以 2,000 上限、10 个并发和“空闲即结束且不丢 sheet”都在一个锁内原子判断；也顺带绕开了 Channel 1,000 条的默认上限。
- grading job 是顶层 Flow（`GradingJobFlow`），由 `StartGrade` 用稳定 Flow ID 和 requestId 启动，`ObserveGrade` 按 claimed runId 用 `describeFlow` 跟踪终态，符合 skill 里 “Top-level child Flows / 从 run status 得知 child 结果” 的规则。
- 最严重的 Dex 规则问题：无硬性违规。主要代价是 `ObserveGrade` 用 1 秒 Timer 轮询：每个 slot 每小时约 3,600 次 Step 执行，加上每次 `admit` 都整体重写最多 2,000 条的 `queue` Attribute，session 历史和写放大偏大。skill 的 Flow boundaries 规则（避免在每次 poll 上跨 Flow 调用）和 SubFlow 设计（child 终态直接作为 Condition 结果）可以避免这一成本。
- `ScoreSheet` 设 `maximumAttempts(1)`：一次瞬时 HTTP 错误就让该 sheet 记为 failed，需要 marker 手动 regrade；这是有界的，rubric 通过，但业务上偏保守。异常导致无 `result` 时 slot 会再占 1 小时（`WaitForScoringExpiry`），是为了尊重 license 的有意设计。
- Java 阻塞 I/O 无法响应取消，但已设置 HTTP client timeout（60.5 分钟），符合建议。
- rubric 未覆盖（加分）：admission receipts AttributeMap 做幂等去重，不依赖每 run 只保留 1,000 个 request ID；首批超 2,000 时返回 `retryLaterFromIndex`；controller 对锁冲突有退避重试。
- rubric 未覆盖（减分/复杂度）：额外的 regrade 机制（`regrades-<key>` 队列 run、`previousRunId` 校验）超出需求，增加了状态和分支，但未见正确性问题。
- 服务日志：41 次 `score_sheet` 全部 ok，无重复应用、无多 reference。

10/10
