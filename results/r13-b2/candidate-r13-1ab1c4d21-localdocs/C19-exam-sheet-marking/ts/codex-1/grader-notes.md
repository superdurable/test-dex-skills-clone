# b7138607 / C19-exam-sheet-marking 评分笔记

- 整体质量：高。设计和参考不同但正确：grading 是 top-level `GradingJobFlow`（稳定 Flow ID + requestId，业务号可查可 regrade），session 用 Attribute `waiting-queue` + `active-grading-numbers` 代替 Channel + 10 个 worker Step，`admitSheet` RPC 与 `FinishGrading` 共用 `sessionLock`，结束判定和入队在同一把锁下原子完成，等价于 `ForceCompleteIfChannelsEmpty`。
- 调用 provided scoring service 在 `ScoreSheet.execute`，传了 `grading_number`；heartbeat/method timeout 都超过 1 小时，重试有界，`AbortSignal` 传到调用；services-summary 没有重复 apply。
- 最严重的 Dex 问题（不违反 Must，属效率/成本）：`AwaitGrading` 每 1 秒 Timer 轮询一次，并在 Execute 里通过 Client `describeFlow`（src/session.ts:110-123）。一次 1 小时的 grading 约 3,600 次 Step 执行，10 路并发时每 session 每秒约 10 次 commit，history 大量增长。skill `flow.md#child-jobs-with-their-own-identity` 推荐 child 通过 report RPC 发到 Channel，再配一个较长的 reconcile Timer；按这个做可以省掉大部分轮询。
- 次要问题：waiting 队列是一个最多 2,000 条 `GradingJob` 的 JSON Attribute（每条带两个 64 位 hex），每次 send 和每次出队都整块重写（约 600KB），写放大是 O(n^2)。skill `channels-and-updates.md` 建议逐条命令用 Channel 排队。这仍在 16 MiB 单值上限内，所以不扣分。
- 业务选择：`maximumAttempts: 1`，失败后 `SettleInterruptedScore` / `SettleMissingGrade` 都要等满 1 小时才释放 license slot，一次瞬时网络错误会占用 1 个 slot 1 小时。这样避免了 scoring 被自动重复调用，代价是吞吐下降。
- `AwaitGrading` 发现 run ID 变了就 throw（src/session.ts:120），只能靠重试预算耗尽结束。现在的 regrade 路径用 `busy` 防住了，所以只是潜在风险。
- rubric 没覆盖到的好处：regrade 由 session 串行化（`busy`）；session 结束后另起 `regrading-session` dispatcher，limit 不变，原 session 保持关闭；Idempotency-Key 让 station 重发是幂等的。
- rubric 没覆盖到的坏处：轮询频率和 Attribute 队列写放大都不在 rubric 里。另外 controller 额外做了 regrade、lookup 和多层重试，复杂度高于 "minimal controller" 的要求。
- 对 visualize 的 `unused_resource` 警告（`grading-job` 在 grading.ts 里没有直接访问）：它由 Client 在 start 时写入、在 session 和 controller 里读取，属于正常用法。

10/10
