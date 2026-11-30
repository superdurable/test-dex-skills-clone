# C4-budget-revision / 436e5c39 评分笔记

- 整体质量高：Go 解答的结构与 critical section pattern 一致。`BeginRound` 发布唯一的 `draftToken` 并 `GoToMany` fork 出每个部门的 `CheckApproval` 和 `FinishRound`。纯 handoff 的 `AcquireDraftToken` 用 `ForOne` 取 token，open、compute、save 是三个独立 Step，各自 `MaximumAttempts: 2`，并通过 `ProceedToOnExecuteFailure` 路由到 `RecordApplicationFailure`，由它记录 failed 并归还 token。
- withdrawn 路径在 `ComputeRevision` 的同一个 Execute 里记录结果、归还 token 并 `DeadEnd`。join 用 `outcomes.ForN(count)`，report 写入已声明的 Attribute `report`，controller 用 `WaitForFlow` 加 `GetAttributes` 读取。compile 和 visualize 都通过。
- 最严重的 Dex 规则问题：无。没有在 WaitFor 里调用外部系统，没有 Attribute 锁，没有 cancel 掉 section 内的 Step。
- 次要观察（不扣分）：`CheckApproval` 和 `ComputeRevision` 把 `HeartbeatTimeout` 设成与方法超时相同（6h 和 30m），也没有 heartbeat，等于关掉了 heartbeat 对卡死 Worker 的检测。skill 建议长时间运行的 Step 记录 heartbeat。
- 次要观察：`SaveRevision` 先调用外部 save，再在同一个 Execute 里 `Balance.Set`。重试时会再调一次 save，真实服务需要幂等或带 request key。fake 场景下没问题，rubric 也不检查。
- rubric 没覆盖到的好的地方：余额以 Dex Attribute 为准，`OpenDraft` 读取上一个 save 后的余额，直接满足 "computed from the budget as the previous adjustment saved it"。start 用输入哈希作 `RequestID`、`IDReuseDisallow` 和 `AlreadyStarted.IgnoreError`，重复启动是幂等的。空列表走 `SkipWaitImmediately`。部门名重复用 `ForceFail` 拒绝。
- rubric 没覆盖到的差异：check 失败的部门 `StartedAt`/`FinishedAt` 为 null（README 有说明），参考答案填的是同一时刻。两种都合理。
- 没有失败项，所以不需要指出哪条 skill 指引本可避免失败。

rubric_passed/rubric_total: 14/14
