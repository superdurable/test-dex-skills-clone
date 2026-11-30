# da42718d / C7-adoption-withdrawal 评分笔记

- 总体：功能正确、编译与 visualize 均通过，但设计明显偏重。HomeVisit 作为顶层 Flow 由 Client 以稳定 ID `visit-for-<number>` 启动，设 21 天 Flow timeout；结果经 `reportVisitOutcome` RPC 回报，并另有每 5 分钟一次的 `MonitorHomeVisit` 对账。
- 并发设计：撤回、顾问决定、访视结果都在 `application-state` 锁下写进 `candidates` Attribute，并发同一个 `decision-wakeup` Channel。`DecideApplication` 在持同一把锁的 Execute 中先检查撤回。README 写明了“同时”的定义，同一轮内撤回总是胜出，决定不会被覆盖。
- 停止访视用的是访视 Flow 自己的 `stopVisit` RPC（业务停止，写 STOPPED 后由 ReportVisit ForceComplete），没有用 Client `StopFlow`。它对 not active/closing 做了处理，确认停止后才关闭 application，保证与 StopFlow 等价，并且多记录了 `stoppedBy`。
- 最严重的 Dex 规则问题：没有违规。持锁的 Step 和 timeout handler 都不做外部调用，符合 SKILL.md 中“No external call under a lock that an RPC takes”。`candidates` 没有单独加锁，但所有写入者共享 `application-state` 锁，符合“a few writers may share one Attribute lock”。
- 小问题（不扣分）：
  - 访视期间每 5 分钟一次的对账，加上访视自身每 15 分钟一次的轮询，最长 21 天，会产生大量 Step 历史。
  - `RequestIds.retryLockConflict` 在 Execute 里 `Thread.sleep` 退避。
  - 顾问拿到 `RECEIVED` 后，决定仍可能被同一轮的撤回覆盖。README 已说明这一点，但对用户不够直观。
- rubric 遗漏：
  - rubric 3/4/5 按 SubFlow + 专用撤回 Channel + StopFlow 的形状写，没有覆盖“单一 wakeup Channel + 锁内候选集合”和“业务 stop RPC”这类等价设计，本次按评分规则 2 判通过。
  - rubric 没有考察设计的简洁性。本方案比 skill 中 Cancel with child Flows 的配方复杂得多（5+5 个 Step、对账轮询），按 patterns.md 的配方会简单很多。
- 若遵循 skill 的 Cancel with child Flows 配方（`AnyOf(withdrawal, SubFlow)` + `client.stopFlow(subFlowID)`），可以省去对账 Timer 和候选集合，同样满足全部要求。

rubric_passed/rubric_total = 14/14
