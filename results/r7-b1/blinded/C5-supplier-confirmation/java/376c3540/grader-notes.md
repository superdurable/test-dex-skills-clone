# 376c3540 / C5-supplier-confirmation 评分说明

- 整体质量：编译和 `dexcli visualize` 均通过；Flow 结构清楚，fulfilment 在确认分支的 Step Execute 中、带稳定引用和有界重试，控制器的启动（稳定 Flow ID + Request ID）、RPC 调用、关闭后迟到调用处理和 Attribute 读取都正确。
- 设计取向：方案没有采用 Deferred choice（每种决定一个 Channel、Execute 按胜出 Condition 路由），而是把决定放进 RPC：`decide()` 在 `purchase-order-outcome` 锁下"先写者赢"，再向唯一的 `answerSignals` 发一个唤醒信号；`AwaitSupplierAnswer.execute` 在同一把锁下读 Attribute，`null` 即视为超时。在锁的保护下它本身没有竞态，接近 skills 的 "Close a reply window with an Attribute lock"。
- 最严重的 Dex 规则问题：用锁顺序在 RPC 里裁决有优先级的事件，丢掉了"同时到达时确认优先"（README.md:15-17 自己承认），违反 skills 的 "Never decide between ranked events in an RPC by lock order" 和 Decision with Deadline 的 "RPCs only publish"。
- 次要问题：Execute 不调用 `hasTimerFired`，而是从"没有记录结果"推断超时（skills："never infer 'deadline passed' from 'no Channel result'"）；持锁的 Execute 没有设置短重试预算（reply-window 规则要求）；Channel 只发 status，note 存在 Attribute 里。
- rubric 未覆盖：好的方面包括 fulfilment 失败转到 `RecordFulfilmentHandOffFailure`、控制器对 `RpcLockConflictException` 做有界退避重试、测试用 `skipTimer` 测超时分支；不好的方面是 `FlowNotActiveOrNotFoundException` 也包括 Flow 不存在的情况，控制器之后的 `getAttributes` 会抛出而不是给出明确答复。
- 若遵循 skills：按 dex-app-builder SKILL.md 中 Decision with Deadline 一行（"RPCs only publish"，每种决定一个 Channel、按优先级声明）和 core/patterns.md 的 Decision with Deadline 伪代码（Execute 先判断胜出的 Condition，Timer 胜出时再看 Channel size），可同时避免第 1、2、4 项失败；若要保留回复窗口锁，应按 "Arbitrate by business priority" 收集候选再按优先级裁决。
- 10/13
