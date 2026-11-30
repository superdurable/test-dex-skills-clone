# 762154f3 / C5-supplier-confirmation 评分说明

- 总体：编译和 `dexcli visualize` 都通过。单个等待 Step `AwaitSupplierResponse` 用 `Wait.anyOf(decisionWakeup, Timer)`，配合 `outcome` Attribute lock 实现了 reply window，fulfilment 在确认分支 Step 里，controller 完整。但决策逻辑放进了 RPC，还额外加了一个按毫秒的 grace 等待，设计偏复杂。
- 最严重的 Dex 规则问题：`ResolveDecline.waitFor`（PurchaseOrderFlow.java:196-201）在拒绝已经被接收之后，用 `System.currentTimeMillis()` 比较加 1s Timer 等一段 grace，让之后才提交的同毫秒 confirm 能改掉结果。SKILL.md:271 明确写了 "never wait for new events with a clock or Timer grace window"。
- 第二个问题：RPC 直接写最终 `outcome`（:91 CONFIRMED，:117 CANCELLED），只发布一个 Boolean 唤醒消息，note 没有进 Channel。这违反了 "RPCs only publish" 和 "The reply RPC ... changes only the window flag; the waiting Step's Execute decides the outcome"（SKILL.md:248,271；patterns.md:555）。所以 item 1 和 item 11 不通过。
- 优先级（item 4）：先提交的 confirm 会拒掉后来的 decline。同一毫秒或一起提交时 confirm 优先，所以优先级保住了。不过 "same moment" 被定义成 Worker 时钟的同一毫秒，README 也承认要靠时钟同步，可靠性不如 (a) 的提交顺序或 (b) 的 AnyOf 声明顺序。
- Timer 时长：按 `getFlowStartedAt()+48h-now` 计算并向上取整到秒（:155-157）。RPC 按同一个截止时间拒绝，重试后结果一样，所以判为结果等价，不扣分。
- rubric 没覆盖到的地方：好的方面，RPC 用 lock 加 `isTransactional`，controller 对 `RpcLockConflictException` 做了有上限的重试，关闭后的调用返回已存的 outcome；`disposition` Attribute 记录了处置结果。坏的方面，RPC 在 Worker 上用 `Instant.now()` 判断截止和同毫秒，所以 RPC 的接收结果依赖 Worker 和 server 的时钟偏差。
- 如果遵循 skill 本可避免的失败：按 SKILL.md:271 的定义 (a)，RPC 只发布 note 并关闭 window flag，由 Execute 决定和记录 outcome，item 1 和 item 11 就能通过。不用 grace 等待，直接用 (a) 的提交顺序或 (b) 的 AnyOf 声明顺序（confirm Channel 在前），item 3 就能通过。参考 patterns.md "Close a reply window with an Attribute lock" 和 "Arbitrate by business priority"。

10/13
