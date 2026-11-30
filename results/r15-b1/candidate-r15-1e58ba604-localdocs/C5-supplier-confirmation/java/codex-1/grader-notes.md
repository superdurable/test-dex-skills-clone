# aaadcef7 / C5-supplier-confirmation 评分笔记

- 总体：Java 实现完整，compile 与 `dexcli visualize` 均通过；单个 `responses` Channel + `orderState` 组合状态 Attribute，RPC 与 `AwaitResponse` Execute 共用 `STATE` 锁，只在 `WAITING` 时记录结果，确认分支才调用真实的 fulfilment 服务（稳定 `Idempotency-Key`，有重试预算和失败路由）；services-log 中两次 hand_over 无重复。
- 最严重的 Dex 规则问题：48 小时截止由时钟判定，而非只由 Dex Timer。`AwaitResponse.execute`（PurchaseOrderFlow.java:182）用 `hasTimerFired() || Instant.now() >= deadline`，WaitFor 每轮用 Worker 的 `Instant.now()` 重算 Timer（:165-167），截止时间锚定在 controller 本地时钟（PurchaseOrderController.java:70），不是 Flow start time。导致 item 2 和 item 12 失败。
- "同一时刻"被定义为同一个 UTC 秒：decline 先挂起到其到达秒结束，同秒内的 confirmation 仍可胜出（`Decline.settlesAtMillis`）。确认优先从未被丢弃，按 skills 中"业务窗口（debounce）先用 Timer 等完再决定"的规则判 item 3、4 通过，但秒边界任意（S.900 的 decline 与 S+1.050 的 confirm 会判 DECLINED），且秒的判定依赖 Worker 时钟。
- RPC 内 `Instant.now()` 对存储截止时间的检查属于 skills 的 hard cutoff 模式，item 1 通过；但这个时钟比较也被复制进了 Execute，这正是失败点。
- rubric 未覆盖（好的）：fulfilment 永久拒绝/重试耗尽后保持 CONFIRMED 并暴露 `handoff=FAILED` 供对账；controller 对 `RpcLockConflictException` 做有界退避重试；关闭后的 RPC 读取保留的 Attribute 返回结果。
- rubric 未覆盖（坏的）：`State.respondByEpochMillis` 由 controller 时钟写入启动 Attribute，多机时钟偏差会移动截止；tie 窗口逻辑在 README 中需要 202 "provisional" 语义，调用方体验更复杂。
- 可避免失败的 skills 指引：`references/core/patterns/control-structures.md`"Close a reply window with an Attribute lock"——"Execute still checks which Condition fired; it never infers the Timer from an open window or an unset outcome"，以及伪代码 `Timer(until the deadline)`；`references/core/step.md` Context 一节——用 Flow run 的 start time（每次重复都相同）而非 wall clock 作为锚点；`references/java/primitives.md`——Execute 只从 `hasTimerFired` 和 `getConditionResults` 判断赢家。
- 11/13
