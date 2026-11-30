# 5addfd37 / C7-adoption-withdrawal 评分笔记

- 整体质量高：`HomeVisitFlow` 是独立的顶层 Flow（Flow ID = visit number），预订 reference 用 `flowId:runId`，跨重试保持不变；轮询用持久 Timer 退避；21 天 Flow timeout 在所有启动入口都设置了；外部调用都放在 Execute 里；schema 完整；compile 和 visualize 都通过。
- 最严重的问题（第 6 项）：`withdraw` RPC 在 `AWAITING_COUNSELOR_DECISION` 状态下，即使 `decide` 已经接受并写了 `pendingDecision`，仍然接受撤回（`AdoptionApplicationFlow.java:133-145`）；`AwaitDecision.execute` 又先检查 `WITHDRAWN`（`:281`）。结果是顾问已经收到 `accepted=true`，之后到达的撤回仍会把申请改成 withdrawn，违反了「顾问决定后的撤回不改变任何东西」。README 把这当作有意设计写了出来。
- 停止 visit 没有用 `StopFlow`，而是调用 visit Flow 的 `stopVisit` RPC（取消预订并结束 job），之后又无条件 cancel。我判为等价通过：它保证同样的结果，也符合「visit team 按 visit number 停止」。
- Client 通过构造函数注入的 `ClientRef` 持有者，启动后再 set，和参考答案的 `Supplier<Client>` 一样，不算违规。不过严格说来，它仍然是构造之后才接上依赖。
- rubric 没覆盖的优点：reconcile Timer 会读取 visit run 的终态，能兜住没有回报的关闭；`RecordVisitOutcome` 在锁下检查 `WITHDRAWN`，所以 Timer 赢下 tie 时撤回仍然优先。
- rubric 没覆盖的缺点：`handleTimeout` 返回 `goTo`（不是关闭决定），Flow 要等 `PollVisit` 下一次轮询（最长 1 小时）看到 cancelled 后才结束，21 天上界会有延迟；`StartHomeVisit` 在 visit number 被别人占用时直接 DECLINED，会覆盖已经写入的 WITHDRAWN 状态。
- 能避免失败的 skill 指引：SKILL.md 和 core 的 Channel/AnyOf 语义（Condition 满足时消息已被消费，由 Execute 按已消费的结果路由），以及 cancel-case 模式：决定被消费之后不再让撤回获胜；或者用同一把锁的窗口，在 decide 被接纳时就关闭撤回窗口（rubric 5(a) 的 outcome 记录变体）。

13/14
