# 7eebf8f4 / C5-supplier-confirmation 评分笔记

- 总体：设计正确且完整。一个 `AwaitPurchaseOrder` Step 用 `Wait.anyOf(confirms, declines, cancellations, Timer 48h)` 做决策，confirmation 先声明；买方取消是同一 AnyOf 的第四个成员；履约在独立 Step 里用 `${flowId}:fulfil` 作为幂等 key；结果写进 `outcome` Attribute，Client 用 `getAttributes` 读取。compile 和 visualize 都通过。
- 最严重的 Dex 规则问题（不影响评分）：`waitFor` 用 `Date.now()` 和 `flowStartedAt` 算 Timer 剩余时长（src/purchase-order.ts:21），截止时间因此依赖 Worker 时钟，时钟偏差会让截止时间变早或变晚。这个 Step 是起始 Step，直接用 `Timer.byDuration(48h)` 更简单也更稳。
- Execute 先查 Channel 再查 `hasTimerFired`，和 rubric 写的顺序相反。因为只有获胜的 AnyOf 分支会消费消息，这样写和先查 Timer 等价，所以判定通过；但 skills 推荐先查 Timer。
- 完成输出只有 `confirmed`/`closed`，declined 和 cancelled 只能从 Attribute 区分；Attribute 在履约成功之前就写成 `confirmed`，如果履约永久失败，状态会和 run 的结果不一致。
- rubric 没覆盖的地方：没有用 Attribute 锁关闭回复窗口（skills patterns.md「Close a reply window with an Attribute lock」）。Timer 胜出后到达的回复，以及两个同时被接受的回复，RPC 都会返回 `submitted`，但实际不起作用。业务允许“迟到的回复不改变结果”，controller 也只返回 submitted 并让调用方去读 outcome，所以可以接受；README 也如实写了这个限制。
- 加分项：start 用 `requestId` 加 `IdReusePolicy.DISALLOW`，RPC 带 `requestId` 去重；run 关闭后的 RPC 返回 closed 和已保存的 outcome；README 说明了已关闭 Flow 的保留期限。
- 如果遵循 skills：timer.md / step.md「Leave Timers unnamed」和直接用 `Timer.byDuration` 的写法可以避免时钟计算；step.md「In Execute, check which Condition won」建议先查 Timer。
- 未发现参考来源泄漏（deferred-choice 模式未出现）。

13/13
