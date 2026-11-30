# 93ea9b83 / C7-adoption-withdrawal 评分笔记

- 整体质量高：编译和 `dexcli visualize` 都通过。`HomeVisitFlow` 是独立的顶层 Flow，用稳定的 Flow ID、Request ID 启动，按业务身份认领，并按 run ID 对账，符合 skills 里顶层子 Flow 的指引。booking reference 是 `home-visit-<runId>`，Execute 重试时保持不变；book、cancel、status 都在 Execute 里调用。
- 撤回没有用 Channel + AnyOf，用的是带锁的 RPC：`StepMovement` + `withCancelingSteps`。这个替代方案能唤醒等待中的 Step，保证也一样，所以第 3 项给通过。停止家访同理：没用 `StopFlow`，而是调用家访 Flow 自己的 `stopVisit` RPC，由家访 Flow 在 Execute 里取消 provider 那边的预约（BOOKING 中的预约也会取消），申请 Flow 要等家访 run 关闭后才关闭，所以第 4 项通过。
- 失败项（第 6 项）：`SettleDecision` 在 decision 被消费之后还要等一个 2 秒的 Timer（`AdoptionApplicationFlow.java:199-201`）。这 2 秒里来的 withdraw RPC 会覆盖已接受的 `DECISION_PENDING`，并取消结算，违反"顾问决定之后的撤回不改变任何结果"。
- 最严重的 Dex 规则问题：`ObserveVisit` 用 3 秒的 WaitFor Timer 轮询家访，家访最长 21 天，算下来约 60 万次 Step 执行写进 history。`polling-and-timers.md` 建议几秒以内的间隔优先用 heartbeat 形态，或者加长间隔，或者让子 Flow 通过 RPC 回报作为 fast path。家访 Flow 默认 30 秒轮询一次，同样偏密。
- rubric 没覆盖的优点：家访号冲突时按身份比对后拒绝认领；staff retry 用新的 Request ID 和 `ALLOW_IF_NOT_RUNNING`；21 天 timeout handler 会去 provider 取消；预约还在路上时取消之后会再确认一次。服务日志里出现的重复 book 都是有意的 retry（新 run，新 reference）。
- rubric 没覆盖的缺点：申请 Flow 在家访号冲突的路径上，如果撤回恰好落在 `RouteAfterLaunch` 和 `RecordVisitOutcome` 之间，`RecordVisitOutcome` 会 deadEnd，`withdrawalCleanup` 就一直停在 PENDING；设计整体也偏复杂，Step 和状态很多。
- 第 6 项怎么能避免：按 `control-structures.md` 的"Close a reply window with an Attribute lock"，第一个被接受的请求就关闭窗口，或者按 AnyOf 的声明顺序决出平局，而不是另加一个仲裁 Timer。
- 13/14
