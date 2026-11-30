# C7-adoption-withdrawal / 77974423 评分说明

- 整体质量较高：`HomeVisitFlow` 是独立的顶层 Flow，`AdoptionApplicationFlow` 通过 Client 用稳定的 Flow ID 和 request ID 启动它，并用 Timer + `describeFlow` 做持久轮询。撤回 RPC 和决定 RPC 共用 `application` 锁，改为在 RPC 里直接写入结果、发出 StepMovement，并用 `withCancelingSteps` 取消等待中的 Step。这是另一种机制，但保证相同，所以 3、5、7 项通过。
- 停止访视用的是子 Flow 的 `cancelVisit` RPC，不是 `StopFlow`。子 Flow 在 `CancelAtService` 里自己去服务端取消，父 Flow 等它关闭；`claimVisit` 会处理"已被取消的启动其实已经发出"的情况。这符合 flow.md:139 给的做法，第 4 项通过。
- 最严重的 Dex 规则问题（第 8 项失败）：应用启动访视时没有设 21 天的 Flow timeout。21 天上限只靠 `AwaitVisit.execute` 里用 Worker 时钟做判断，而且这个判断排在 `service.status` 之后（HomeVisitFlow.java:105 在 :113 之前）。所以查询失败重试，或 Worker 不在时，访视会超过 21 天还不结束。合作方启动的路径用的是 22 天。
- 改进建议：按 polling-and-timers.md:62 的说法，Worker 时钟判断不能代替服务端的截止机制。按 SKILL.md 的 "Child jobs tracked by their own number" 一行和 Flow timeout 一节，启动时设 21 天的 Flow timeout，再加一个负责在服务端取消的 timeout handler。这样能同时满足不依赖 Worker 的上限和"到期取消预约"这两点。
- rubric 没覆盖的好的方面：到期时会去服务端取消预约（推荐项）；服务日志里没有重复生效或多个 reference 的记录。
- rubric 没覆盖的不足：
  - 父 Flow 只按 Flow ID（不带 Run ID）读子 Flow 的状态，而合作方路径允许同一个 Flow ID 被重新使用（ALLOW_IF_NOT_RUNNING），这和 SKILL.md:360 不一致。
  - `stoppedVisitNumber` 在撤回提交时就写入，那时访视还没真正停止；访视已经结束时也会写。
  - `AwaitVisit.waitFor` 里用了 `Instant.now()`。
  - visualize 报的 `locked_method_external_call` 是误报（`outcome.result()` 只是 record 的 accessor）。
13/14
