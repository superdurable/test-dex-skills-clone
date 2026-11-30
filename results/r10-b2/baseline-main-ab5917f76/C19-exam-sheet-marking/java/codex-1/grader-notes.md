# a3f06fcf / C19-exam-sheet-marking 评分说明

- 总体：设计正确且偏重。没有用参考的 SubFlow + 10 个 worker Step，而是“单个 dispatcher（`DispatchSheets`）+ 顶层 `GradingFlow`（`grading-<session>.<sheet>`）+ report RPC 回报 + 30 秒 reconcile Timer”。三个计数器都在 `progress` 锁下维护，submit RPC 和 dispatcher 共用这把锁，等价地满足了 10 个并发上限、2,000 硬上限和“关闭时不丢件”。编译、visualize 都通过，解答自带的验证日志覆盖了 10 个并发、2,000 等待、关闭竞态和失败释放 slot。
- 第 5 项按等价机制判通过：关闭用的是锁内计数器 + `closed` 标志 + `gracefulComplete`，不是在代码里读 Channel size 的快照；RPC 在同一把锁下看到 `closed` 就拒收，所以“接收了的件一定会被评分”成立。
- 第 7 项的 waiting 数来自锁内计数器，不是 Channel size，但它和 publish、consume 在同一 commit 里更新，判等价。
- 两个 waiting Channel（even/odd 交替）用来应对单 Channel 1,000 条的上限，正确。
- 最严重的 Dex 规则问题（轻微）：`LaunchGrade` 遇到身份不匹配的 already-started 时，把它当成 `failed` 计数（MarkingSessionFlow.java:230）。skill 要求记成单独的 rejected 状态，既不算 ended 也不算 failed（SKILL.md “Always catch a child's already-started error”）。在本设计里初次评分几乎走不到这条路径，所以不影响评分。
- rubric 没覆盖的问题：解答自己加了 regrade 队列（复用 `MarkingSessionFlow`，`regrades=true`），这个 Flow 永不关闭、也没有 Flow timeout，超出了需求范围，也让 Flow 类型变复杂。另外 dispatcher 每次 Execute 都持有 RPC 共用的锁，突发提交时冲突会多一些（controller 有重试）。`AwaitGrade` 对每个评分每 30 秒轮询一次，最长一小时，history 会变长。
- rubric 没覆盖的优点：already-started 的身份认领做法（读 run ID、读身份、再确认 run ID）、report 去重、子 Flow 的 timeout 和失败上报路径都按 skill 的 top-level child Flows 规则实现。
- 可避免的点：遵循 skill 的 “Short-lived parent” 骨架（10 个 worker Step + `ForceCompleteIfChannelsEmpty`），可以省掉 dispatcher 的手工分 lane 记账；遵循 rejected-admission 规则可以修正 already-started 冲突的计数。

9/9
