# 64472637 (Java) grader notes

- 整体：结构紧凑、正确。HomeVisitFlow 是独立顶层 Flow（ID = visit-<number>），申请在 OpenVisit 的 execute 里用 Client 启动它，结果经 reportVisit RPC 回到 visitResult Channel。
- 撤回：两个等待都把 withdrawal 放第一位，execute 先查撤回；撤回时 stopFlow 并把 NotFound/NotActive/Closing 当作已停止，再写 stoppedVisit。
- 21 天上限没有用 Flow timeout，而是 visit 唯一等待 Step 里的 21 天 Timer（anyOf(check, Timer)）；按 "等价机制" 判通过，但 README 自己承认 Timer 从等待 Step 开始计时，之前的 Step 若因 Worker 故障拖延会超过 21 天，比 Flow timeout 弱。
- rubric 没覆盖的设计问题：visit 只有在有人调用 checkVisit RPC 时才去问 visit service，没人 check 就在 21 天后判 FAILED；更自然的是 visit 自己定时轮询。visit team 直接 stopFlow 时应用不会收到通知，会一直挂在 AwaitVisit（README 已列为已知缺口，没有 reconcile Timer）。
- 无失败项。
- 14/14
