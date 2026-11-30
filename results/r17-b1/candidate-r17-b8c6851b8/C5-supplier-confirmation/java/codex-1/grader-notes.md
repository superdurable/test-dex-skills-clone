# 61d58bd1 C5-supplier-confirmation 评分笔记

- 整体质量：Java 实现可编译、`dexcli visualize` 通过，调用了提供的 fulfilment 服务（`services-log.jsonl` 两次 `hand_over`，无重复）。设计与参考答案不同：没有 Channel 和 `AnyOf`，而是由 confirm/decline/cancel 三个 RPC 在共享的 `outcome` 锁下直接记录结果，并用 `withCancelingSteps` 取消等待 Step、用 `StepMovement` 启动下一步。等待 Step 只等 48 小时 Timer。按评分规则 2，这种做法与 reply window 等价（锁串行化、同一 commit、不覆盖已记录结果），所以 1、2、11 判通过。
- 最严重的 Dex 规则问题：所有分支都以 `StepDecision.deadEnd()` 结束，没有 `GracefulComplete`，所以 run 永远不会完成（README 说这是有意为之，"Flow remains as a record"）。按 skill，没有活跃 Step 的 Flow 会一直保持运行，结果是每个采购单都留下一个永不关闭的 run；超时取消也不会以 cancelled 正常完成。第 7 项因此不通过。
- 时钟使用：`AwaitDeadline.waitFor` 用 Worker 时钟计算剩余时长（`flowStartedAt+48h - clock.instant()`），时钟同步时结果等价（已记录，不扣分），有时钟偏差时截止时间会随偏差移动。RPC 的准入也用 Worker 时钟（hard cutoff），README 要求 Worker 时钟同步。
- "同一时刻"的定义是 Worker 时钟上的同一毫秒：decline 先进入 1 秒的 `SettleDecline`，只有同毫秒的 confirm 能覆盖它。由于锁会串行化 RPC，这条路径几乎走不到，实际行为就是定义 (a) 的提交顺序，确认优先没有丢失，第 4 项判通过。但这接近 skill 警告的"用锁顺序冒充业务优先级"，设计说明里应该直接说明采用的是提交顺序。
- rubric 没覆盖到的：好的方面有 fulfilment 失败路由（`RecordHandoffFailure`）、稳定的 `Idempotency-Key`、短的锁内 Execute 重试预算、外部调用不在锁内。不好的方面有：decline 挂起期间 buyer cancel 被拒（`EARLIER_ANSWER`）；用 RPC 取消 Step 来代替 `AnyOf` 唤醒，偏离了 skill 的 Decision with Deadline 标准形状。
- 怎样能避免失败：遵守 skill `references/core/step.md` 的 DeadEnd 规则（"Without a pending GracefulComplete, a Flow with no active Steps keeps running"）和 Java primitives 的结束表，在每个终态分支返回 `gracefulComplete(outcome)`，就能让 run 以结果正常完成。按 control-structures.md 的 Decision with Deadline 写法，用 `AnyOf`（answer Channel + Timer + cancel Channel）加上 reply window 锁，就不需要 Worker 时钟计算的 Timer，也不需要 1 秒的 settle 步骤。

12/13
