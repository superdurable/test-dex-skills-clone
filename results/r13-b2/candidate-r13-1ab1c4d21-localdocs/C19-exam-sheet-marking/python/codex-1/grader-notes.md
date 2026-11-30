# C19 6ede32a9 评分笔记

- 总体：设计质量高但偏重。没有用 SubFlow + Channel + 10 个 worker Step，而是用 top-level `GradingJob`（Flow ID 即 grading number），加上 session 内由 `SESSION_LOCK` 保护的 `STATE.active` 槽位列表和 `WAITING` Attribute 队列。所有入口（`admit_work`）和完成（`RecordGrading`）共用一把锁，所以 10 个槽位上限、2,000 等待上限和"空闲即结束"都在同一锁下原子判断，等价于参考设计的保证。
- 首批与启动原子提交（start Attribute），首个 Step 之前送来的单子不会丢；关闭时同一 commit 写入 `closed=True`，之后的 RPC 返回 closed。
- 子 Flow 结果回传走 `ReportScore` -> `finish_grading` RPC（稳定 request ID，`ADMITTED`/`active` 业务去重），符合 skill `flow.md#child-jobs-with-their-own-identity` 的 direct-record 变体。
- 最严重的 Dex 规则问题（rubric 未覆盖）：父 Flow 没有 reconcile Timer。如果 `GradingJob` 被人 StopFlow，或 `ReportScore` 用完 14 天重试，子 Flow 不会回报，槽位就永远占着，session 永远不会结束。skill 要求"把子 Flow 的终态失败路由到能回报的恢复 Step，或保留父 Flow 的 reconcile Timer"；`ScoreSheet` 的失败做了路由，`ReportScore` 自己失败时没有。
- 其他：`GradingJob` 以 `dead_end` 结束后一直保持运行（为了 regrade），开着的 Flow 数会随单子数一直增长；`WAITING` 是最多 2,000 项的单个 list Attribute，每次入队或出队都要重写整个值（写放大），不过没超过限制。
- `ScoreSheet` 用 `maximum_attempts=1`，遇到暂时性 HTTP 错误也不重试，直接记为失败并等 61 分钟才释放槽位。这样能保证不会超过 10 个并发调用，代价是吞吐量，属于业务取舍。有 61 分钟的 httpx client timeout，也用了 async cancellation。
- 超出需求的范围：regrade 流程、session 关闭后的 regrade dispatcher（`remarking-*`）和 request ID 体系，代码量和复杂度都明显高于需求。按 rubric 不扣分。
- rubric 没覆盖到的好处：首批随 start Attribute 一起提交，消除了首个 Step 之前的窗口；中断的评分调用保守地占住槽位，不会让 license 并发超限。
- 若遵循 skill `flow.md` 关于"child 失败或被 stop 时父 Flow 需 reconcile"的规则，就能避免槽位泄漏风险。
- services log：85 ok、8 aborted_by_client，没有重复应用，也没有一个 key 带多个引用。

rubric_passed/rubric_total: 10/10
