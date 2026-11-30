# C19 / 5f4122b5 评分说明

- 总体：设计与参考答案不同，但正确。等待队列（active + waiting）放在一个 `queue` Attribute 里，RPC `admit` 和 `RecordGrading` 用同一把锁做加入、分配名额和结束判断。grading 是用 Client 启动的顶层 `GradingJob` Flow，`StartGrading` 和 `AwaitGrading` 用 Timer 轮询等它结束。上限 10、等待上限 2,000、结束时不丢 sheet 这三条都由锁保证。编译和 visualize 都通过。
- 最严重的 Dex 指导问题：`AwaitGrading` 用 1 秒的 Timer 轮询子 Flow（MarkingSession.java:166）。每轮都是一次 Step execution，写进 history。一次 grading 最长约 1 小时，就是约 3,600 轮；10 个并发就是每小时约 36,000 次 Step execution。skill `polling-and-timers.md` 写明间隔只有几秒或更短时，通常用 heartbeat 形状。用 SubFlow 等待更好（rubric 不计分）。
- `ScoreSheet` 设了 `maximumAttempts(1)`，失败后进入 `ResolveUncertainScore`，等 62 分钟后 forceFail（GradingJob.java:47,84）。`score_sheet` 是 query，可以安全重试。现在连接被拒或 5xx 这类暂时错误不会重试，而是占着名额约 2 小时后失败，只能人工 regrade。rubric 第 10 项接受显式的 maximum attempts，所以这项通过，但业务上过于保守。
- rubric 没覆盖的问题：`receipts` AttributeMap 每接受一个 sheet 就多一个实例，没有上限也不清理（attribute.md 的检查项问每个会增长的集合是否用了有界布局）。`queue` 每次 RPC 都整体重写，最多约 2,000 个 Job，没有超过 16 MiB 的单值上限，但写入成本大。
- rubric 没覆盖的优点：重复发送同一个 sheet 是幂等的（按 receipt key 去重，候选人不一致时返回 409）；用 requestId 加 ignoreAlreadyStarted 启动 session，重试是安全的；锁冲突时有带上限的退避重试；有 regrade 流程，包括 session 结束后改走 `regrades-<n>` 队列（不计分）。
- 客户端超时：HTTP 超时是 1h+15s，略大于 61 分钟的 method timeout。Java 的阻塞 I/O 无法观察 cancellation，这一点可以接受。
- RPC `admit` 写 Attribute，并直接返回下一个 Step，不调外部服务，符合 RPC 规则。如果按 skill `rpc.md`「入队用 Channel」的建议，会是更常见的形状，但现在的锁方案保证同样成立。
- 结果：10/10
