# C4-budget-revision / f6bc1e9b 评分笔记

- 总体质量高：compile 和 visualize 都通过；一个 Flow 一轮，`StartRound` 用 `goToMany` 并行发起每个部门的 `CheckApproval`，另起一条唯一的 apply lane `ApplyNext -> OpenDraft -> ComputeFigures -> SaveSheet -> ApplyNext`。
- 互斥机制和参考答案不同：没用 token Channel，而是 check 结果发到 `verdicts` Channel，由唯一的消费者 `ApplyNext` 串行处理。只有 `ApplyNext` 会进入 `OpenDraft`，每个出口（saved、withdrawn、三个 Fail* 恢复 Step、rejected、check-failed）都回到 `ApplyNext` 或 `Report`，所以互斥、不丢失、不重复的保证和 token 方案一样，rubric 2/4/5/9 按等价机制判 pass。
- 没有严重的 Dex 规则违规：没有取消 section 内的 Step；WaitFor 只等 Channel；外部调用都在 Execute 里并带 idempotency key；schema 声明完整；`heartbeatTimeoutMs` 设为不低于 `executeMethodTimeoutMs`，符合 typescript/primitives.md 对静默长调用的写法。
- 小问题：`ComputeFigures`/`SaveSheet`/Fail* 跳转时把 `roundId` 填成 `context.flowId`（Report 优先读 `round-id` Attribute，不影响结果）；被拒或 check 失败的部门没有 startedAt/finishedAt（合理）；`CheckApproval` 在 Execute 里占用 Worker slot 数小时，README 已说明并把 Worker 调到 64 slots。
- rubric 没覆盖的优点：多加了 `CheckFailed` 恢复路径，check 本身失败也会计入报告，join 不会卡住；用 `balance-cents` Attribute 保证每个调整基于上一个保存的结果计算；controller 校验部门不重复，因为 outcomes 用 department 做 AttributeMap key。
- rubric 没覆盖的风险：串行 lane 把 approval 被拒、check 失败也放到 lane 里登记，lane 本身是单点但不做外部调用，不会被卡住；rubric 只按 token 写法描述，对这种单消费者设计需要靠"等价机制"条款判断。
- 没有失败项，不需要指出对应的 skill 指引。patterns.md 的 Critical section 段（token + 纯 handoff + 每个出口归还 token）是参考做法；本解答的单 lane 满足同一组不变量。

rubric_passed/rubric_total: 14/14
