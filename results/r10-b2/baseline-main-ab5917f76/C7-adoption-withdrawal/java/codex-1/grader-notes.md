# b2859723 / C7-adoption-withdrawal 评分笔记

- 总体：质量高。`HomeVisitFlow` 是独立的 top-level Flow，由 `BookVisit` 通过 Client 用稳定 Flow ID `adoption-visit-<n>` 和 Request ID 启动，并做了 already-started 时的身份核对、按 run ID 绑定。这正是 skill `flow.md#child-jobs-with-their-own-identity` 的配方。compile 和 visualize 都通过，没有诊断。
- 抢占：没有依赖 `AnyOf` 的 canonical order。withdraw RPC 在 `application-state` 锁下写入 `withdrawalRequested` 并 publish；`ApplyVisitResult`、`AwaitCounselor` 用同一把 execute lock 先检查这个标志。Timer 先赢时 withdrawal 也照样胜出，符合 skill "Close a reply window with an Attribute lock" 的做法。
- 停止访视：没有用 Client `StopFlow`，而是调用访视 Flow 的 `stopVisit` RPC，由它 `forceComplete` 关闭自己；not-active/not-found/closing 都按已结束处理。保证等价，所以判通过。代价是这个 RPC 要 Worker 在线才能执行，`StopFlow` 不需要。
- 最需要注意的 Dex 问题（不算硬违规）：父 Flow 只靠每 5 分钟一次的 reconcile Timer 轮询子 Flow 的终态，子 Flow 不回报。一个 21 天的访视会在父 Flow history 里留下约 6000 轮 `AwaitVisit`+`ApplyVisitResult`，结果最多晚 5 分钟才被看到。访视 Flow 自己每 15 分钟轮询一次服务，约 2000 轮。skill 允许 Polling Step，但它的配方让子 Flow 通过父 Flow RPC 往 Channel 回报，再配一个低频 reconcile，这样更轻。
- 其他：访视 fail 用 `forceFail` 结束子 Flow，这是为了支持 `ALLOW_IF_PREVIOUS_FAILED` 重试，能接受。workspace 的 `.work/` 下留有 server 状态、日志、SDK 源码 jar 和 race-src 副本，比较乱，但不影响评分。
- rubric 漏掉的：没有检查父 Flow 轮询子 Flow 带来的 history 增长和延迟；没有检查 Step 持锁时有没有调用外部系统。本解答在这一点上做得好：持锁的 Step 都不调外部，`BookVisit`、`AwaitVisit`、`StopVisitForWithdrawal` 不持锁。
- rubric 第 4、2 项写的是具体机制（`StopFlow`、Flow output）。本解答用 RPC 协作停止、用 Attribute 读终态替代，按评分规则 2 判通过。
- 可避免的问题：按 skill `flow.md` 的 Channel 变体，让子 Flow 通过 `recordChildOutcome` RPC 回报，就能把 reconcile 间隔放大到小时级，消除 history 膨胀。

14/14
