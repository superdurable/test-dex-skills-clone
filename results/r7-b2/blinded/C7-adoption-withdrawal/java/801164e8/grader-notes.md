# C7-adoption-withdrawal / 801164e8 评分说明

- 整体质量：编译和 visualize 都通过。设计比参考答案复杂得多，但大体正确。HomeVisitFlow 是独立的顶层 Flow（Flow ID `HV-<n>`），由 `StartHomeVisit` 在 Execute 里用 Client 启动；结果通过 `reportVisitResult` RPC 发回，另有每 6 小时一次的 `describeFlow` reconcile 兜底。controller 覆盖了启动、撤回、决定和读取，还附带 visit 的直接启动、停止和重试。
- 撤回优先：没有用"撤回 Channel 先声明"的做法，而是用 skill 的 Arbitrate by business priority 模式。`window` Attribute 加锁，候选事件存进 Attribute，每轮一个不带数据的 wake-up Channel，Execute 在锁内先检查 withdrawal（`AdoptionApplicationFlow.java:199,272`）。按评分规则 2 判 3/5/7 通过：在锁内关闭轮次之前收到的撤回都会胜出，保证比参考答案更强。
- 最严重的 Dex 规则问题：第 8 项，21 天上限。两处启动 visit 都没有设 Flow timeout，而是用 `ExpireVisit` 的 21 天 Timer 再接 `ReportVisitOutcome` 和 `forceComplete`。这要靠 Worker 跑完三个 Step，不由 server 强制执行；`ExpireVisit` 还要等 `AwaitVisitResult` 在外部调用期间一直持有的 `visitResult` 锁。这违反 SKILL.md:266 的 "A deadline for the whole Flow uses the Flow timeout"，以及 patterns 表里的 "give every child its own Flow timeout"。
- 次要问题，在 Execute 锁内做外部调用（违反 SKILL.md:271 和 self-check.md:70 的 "Locks cover short commits only"）：
  - `HomeVisitFlow.AwaitVisitResult` 持有 `visitResult` 锁时调用 `visitService.getResult`。
  - `AdoptionApplicationFlow.AwaitVisitOutcome` 持有 `window` 锁时，reconcile 路径调用 `describeFlow` 和 `getAttributes`。这期间撤回 RPC 会收到 `RpcLockConflictException`；controller 重试 20 次（约 10 秒）后会把异常抛给申请人。
- 其他小问题：visit 编号由申请编号推出（`HV-<n>`）。如果合作方已经用同一编号直接启动过 visit，`StartHomeVisit` 会抛 `FlowAlreadyStartedException`，5 次重试用完后 Flow 失败。参考答案用 SubFlow 自动生成的 ID，没有这个冲突。
- rubric 没覆盖到的：好的方面，候选事件和 RPC 都做了幂等，visit 报告失败时有 `onExecuteFailureProceedTo` 兜底，stopFlow 的 not found 和 closing 都按"已停止"处理（ACTIVE 要求下 not found 映射为 `FlowNotActiveOrNotFoundException`，已核对 SDK 源码）。坏的方面，Execute 锁内的外部调用和 controller 的 lock-conflict 重试上限都不在 rubric 里。
- 照着做就能避免失败的 skill 指引：SKILL.md 的 "Deadlines race in one waiting Step" 一条（"A deadline for the whole Flow uses the Flow timeout"），以及 patterns 表 "Cancel the case and its child Flows" 一行的 "give every child its own Flow timeout"。外部调用不持锁：SKILL.md "Locks cover short commits only"，即长时间的工作不加锁做完，再用一个短的加锁 Step 提交。

13/14
