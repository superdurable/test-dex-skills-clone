# C7-adoption-withdrawal / df375222 评分笔记

- 总体：设计完整、考虑周到。HomeVisitFlow 是独立的顶层 Flow，Flow ID 就是 visit number，通过 RPC -> Channel 把结果送回申请；21 天上限由 Flow 内的 durable Timer watchdog 实现，和长轮询 Execute 共用 `visit-outcome` lock；撤回时由后续 Step 在 Execute 里 `stopFlow` 并容忍 not found / not active / closing。compile 通过；`dexcli visualize` 失败（`dynamic_class`、`unknown_step_target`，原因是用 `() => Step` 闭包延迟引用 Step）。
- 最严重的 Dex 规则问题（rubric 5）：`decideApplication` RPC 在 handler 里直接把状态定成 approved/declined（adoption-application-flow.ts:222-230），counselor 等待是 `Wait.until(counselorDecisions)`，里面没有撤回 Condition。所以决定和撤回同时到达时按 lock 顺序裁决，决定可能赢，不满足"同一时刻撤回胜出"。controller.ts:77 说用更长的 back-off 让撤回优先，这个说法不成立。
- 撤回没有用 Channel，用的是加锁的 RPC + `cancelingSteps` + `nextSteps`。所有写 `application-state` 的地方都声明同一把 lock，保证一样，所以 rubric 3 判通过。但它违反 rpc.md 的 "Do not decide the outcome in the handler"（撤回和决定都在 handler 里定结果），也偏离 patterns.md 的 Cancel with child Flows 写法（取消 Condition 放在每个等待的第一位）。
- rubric 没覆盖到的问题：`AwaitVisitResult` 每小时用 Timer 醒来、`describeFlow` 后 `goTo(this)`，属于 Polling 小节 "Never: WaitFor a Timer and GoTo the same Step to poll again" 的反模式（只作兜底）；`RecordVisitServiceFailure` 没有取消 `VisitDeadline`，服务失败后 visit Flow 还会开着，最长到 21 天；`stoppedVisitNumber` 在 stop 之前就由 RPC 写入，visit 已结束时也会写。
- rubric 没覆盖到的优点：visit 支持合作方直接发起、按编号停止和重试；controller 能区分已关闭的 Flow 和不存在的 Flow；锁冲突会有限次重试。
- 能避免失败的 skill 指引：patterns.md "Cancel with child Flows"（撤回走 Channel，并在每个等待里列在第一位，包括 counselor 等待）；rpc.md "Do not decide the outcome in the handler. Start a follow-up Step"；TS primitives.md 关于 movement target 用 `StepRef` 或已注册实例（可以修掉 visualize 的错误）。
- 13/14
