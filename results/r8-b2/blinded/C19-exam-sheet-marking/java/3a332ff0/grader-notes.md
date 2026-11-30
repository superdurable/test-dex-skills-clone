# 3a332ff0 C19-exam-sheet-marking 评分说明

- 总体质量高：两个 Flow（`SessionFlow`、`GradingFlow`）同一 Registry，10 个 `TakeSheet` 固定 worker 用 `forOne()` 取单，编译和 `dexcli visualize` 都通过。
- 结束规则没用 `ForceCompleteIfChannelsEmpty`，而是用一个 `outstanding`（等待+评分中）计数器：`submitSheet` RPC 与 `TakeSheet`/`RecordOutcome` 共用 `session-state` 锁，publish 和 +1 在同一 commit，`RecordOutcome` 在锁内看到 0 才 `forceComplete`。这样提供同样的保证（不丢单、无竞争），而且 2,000 上限也是硬上限，按评分规则 2 判通过。
- 评分作业是 Client 启动的顶层 Flow（Flow ID = grading number），用 RPC 回报到 `ChannelMap` 再加 15 分钟对账 Timer 来持久等待，属于 rubric 认可的替代方案。
- 最严重的 Dex 规则问题：`submitSheet` 带 Attribute 锁，而 10 个 worker 和成批到达的工作站经常争这把锁，可 `MarkingController.sendSheet` 没捕获 `RpcLockConflictException`，也没有有界退避重试（见 `core/attribute.md` 锁冲突条和 `java/error-handling.md`），工作站会直接收到异常，而不是"稍后再发"。rubric 把这一点写成"may"，所以没扣分。
- 偏离 skill 的地方：waiting 是从计数器推算的，不读 Channel size（`core/patterns.md` 说"不要另存 waiting 计数器"）；这里计数器在锁内维护，可以接受。空首批不在 controller 拒绝，而是靠 RPC 在 state 为 null 时拒收，和 skill 的 intake gate 骨架一致。
- rubric 没覆盖的风险：`StartGrading`/`AwaitGrading` 用默认重试策略，Client 调用持续失败到重试耗尽时整个 session Flow 会失败；`submitSheet` 没传稳定 request ID，超时后重试可能把同一张卷重复入队（`core/error-handling.md` RPC request ID 条）；`ClientRef` 在构造之后才 set Client，是延迟绑定。
- rubric 没覆盖的优点：失败的评分（`onExecuteFailureProceedTo(RecordFailure)`、对账）也会释放名额并计入 failed；controller 提供按 grading number 查询和重评。
9/9
