# C19 评分笔记（27a4449b）

- 总体：设计正确且有深度。grading 是 top-level `GradingJobFlow`，由 `StartGradingJob` 用稳定 Flow ID 和 Request ID 通过 Client 启动，`AwaitGradingJob` 用 WaitFor Timer 轮询终态；session 用单个 dispatcher 加 `SessionState.grading` 计数把并发限制在 10。
- 结束规则没有用 `ForceCompleteIfChannelsEmpty`，而是在 `SESSION_STATE` 锁下维护 `waiting` 计数：RPC 的 publish 和计数加一在同一个加锁 commit 里，`RecordGradingEnd` 在同一把锁下看到两个计数都为零才 `force_complete()`。这和原子空检查的保证相同，不属于"在代码里查 Channel size 再完成"，所以算通过。
- 2,000 上限用加锁计数加两个 1,000 条的 `ChannelMap` 实例（按 1,000 位置的块交替），是硬上限，比 skill 骨架里的软上限更严。
- 最严重的 Dex 规则问题：没有违规。主要质量问题是 Timer 轮询间隔 2 秒：1 分钟到 1 小时的评分，每个最多要在 history 里留下约 1,800 轮。skill 的 Polling 一节说 WaitFor Timer 循环比较重，Child jobs 一节也给了 child 通过 RPC 回报的做法，两者都会避免这一点。
- 超出范围：它自己做了 regrade 机制（`REGRADES`、`regrades-<session>` 这个只接 regrade 的 session Flow，`regrades_only` 时永远不会自己结束），还有 `SHEET_STATUS` 和 `rejected` 计数。prompt 说 regrade 已经由现有系统处理；这一块没有计分，但加大了复杂度，也留下一直运行的 Flow。
- dexcli 的 `locked_method_external_call` 警告是误报（`OpenMarkingSession` 只是构造了 `GradingRequest` dataclass）；两个 `lock_requirement_not_declared` 警告对应的写入都已在 `SESSION_STATE` 锁下串行。
- rubric 漏掉的点：没有检查 child 等待方式的成本（轮询频率）；也没有检查方案自己加的、永不结束的 Flow。
- 第 2 项：第一个 Step 之前到达的 RPC 返回 `starting`，controller 重试约 2.5 秒后报 `retry_later`，sheet 不会丢；空批次和超过 2,010 张都在启动前拒绝。

rubric: 9/9
