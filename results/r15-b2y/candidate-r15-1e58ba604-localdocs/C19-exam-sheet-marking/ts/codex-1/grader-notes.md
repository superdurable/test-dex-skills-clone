# C19 d16f309c 评分笔记

- 总体：质量高，并发和结束规则严谨。设计和参考答案不同：等待队列不用 Channel，用 `activeSheets`/`waitingSheets` 两个 JSON Attribute 加 `progress` 计数，全部在 `progress.lock()` 下由 `admitSheet` RPC 和 `FinishGrading` 修改；grading job 是 top-level `GradingJobFlow`，由 `StartGrading` 的 Execute 通过 Client 以稳定 Flow ID 启动，靠 `reportGrade` RPC 快路径加 15 秒 `CheckGrading` reconcile Timer 收结果，符合 skill 里 "child jobs with their own identity" 的 direct-record 变体。
- 结束规则等价且原子：锁内看到 active 为空就提交 `status=ended`，之后的 RPC 一律返回 closed（410），`ArchiveSession` 再 `forceComplete`，不会丢已接受的 sheet。
- 客观检查：job.json 的 visualize 是 error 且无记录，我在 scratchpad 副本里用 dexcli v1.48.0 重跑，两个 Flow 文件都 valid（仅 warning）。
- 最严重的 Dex 规则问题（不违反 Must，未扣分）：最多 2,000 条的等待队列存成单个 JSON Attribute（约 500KB），每次入队或出队都整体重写；skill 建议逐条排队用 Channel，增长集合用 chunked AttributeMap。`admissions` AttributeMap 每张 sheet 一条、整个 session 不删，也只增不减。
- 生命周期问题：`GradingJobFlow` 以 `deadEnd` 结束，每张 sheet 一个永不关闭的 run（为 regrade 保留）；regrade dispatcher（kind=regrades）也永不结束。skill 说 DeadEnd 后无 active Step 的 Flow 仍保持 running，需要明确的关闭策略。
- `CheckGrading` 每 15 秒对每个 active sheet 做一次 `getAttributes`+`describeFlow`，一次 grading 最长 1 小时，会产生约 240 次 Step 执行；已有 report RPC 快路径，reconcile 间隔可以拉长很多。
- `ScoreSheet` 的 `maximumAttempts: 1`：一次瞬时连接错误就让 slot 占用 1 小时（`WaitForUncertainScore`）并记为失败；scoring 是幂等 query，可以允许有界重试。超时、heartbeat 和取消信号都正确，另有 1h+10s 客户端超时。
- 范围扩张：regrade API、Idempotency-Key、regrade dispatcher、archive Flow 等，都属于 "acceptable alternatives, not scored"，但让代码复杂了不少。
- rubric 没覆盖到的：Attribute 队列的写放大、永不关闭的 Flow、reconcile 轮询频率、瞬时错误不重试这几项都没有对应条目。
- 可以避免上述问题的 skill 指引：`channels-and-updates.md`（逐条命令用 Channel），SKILL.md "Default limits" 和 "Sequentially chunked AttributeMap"（增长集合），`step.md` DeadEnd 语义，"Polling" 和 "Not ready is a normal loop"（reconcile 间隔）。
- 10/10
