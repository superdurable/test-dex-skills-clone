# f4c9e403 / C4-budget-revision 评分说明

- 总体质量高：TypeScript 编译和 `dexcli visualize` 都通过；Flow、fake services、controller 齐全，输入校验严格，README 说明了本地运行方式。
- 设计没有用参考答案的 token Channel，而是一个单消费者链：`TakeApproval` 用 `approvalResults.forOne()` 取一个审批结果，走完 `OpenDraft`/`ComputeRevision`/`SaveRevision`，再由 `RecordOutcome` 回到 `TakeApproval`。同一时刻只有一条链，所以互斥成立，保证和 token 一样（持久、不丢、不重、无竞态），按评分规则 2 判为通过。
- 审批失败也发布到同一个 Channel（`RecordApprovalFailure`），所以每个部门恰好产生一个 outcome，`remaining` 计数式的 join 正确；报告放在 Attribute `budgetReport`，运行中和结束后都能读。
- 没有发现严重的 Dex 规则违规。小问题：`TakeApproval` 和 `RecordOutcome` 没有 `ExecuteFailure` 路由，只在不变量被破坏时才会抛错，风险很低；`maxAdjustments = 998` 是作者自己加的上限，prompt 里没有。
- rubric 没覆盖的优点：余额由串行链在同一次 commit 里更新，每个 draft 都基于上一笔保存后的余额；save 重试复用已算出的数值；controller 用 requestId 加 `ignoreAlreadyStarted` 让启动幂等。
- rubric 的盲点：第 2、5、9、13 条按 token 写的，对"单消费者串行链"这种等价设计要靠评分规则 2 判断；以后可以在 rubric 里把它列为可接受的替代方案。
- 没有失败项，不需要指出哪条 skill 指导能避免失败。
- 14/14
