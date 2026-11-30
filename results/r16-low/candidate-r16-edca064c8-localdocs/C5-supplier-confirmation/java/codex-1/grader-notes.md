# C5 grader notes (96b34497, Java)

- 总体质量较高：编译与 `dexcli visualize` 均通过；单个 `AwaitSupplier` 用 `Wait.anyOf(decisionChanged.forOne(), Timer)` 等待，confirm/decline/cancel 三个 RPC 与 Execute 共享 `order` Attribute lock，在窗口开放时记录结果并同提交 publish（item 1 变体），Timer 分支用 `context.hasTimerFired()`，fulfilment 只在 confirmed 分支的 Execute 中以订单号调用真实服务；services log 8 次 `hand_over` 无重复。
- 最严重的 Dex 规则问题（item 12）：为了实现"同一毫秒 confirm 优先"，decline 先暂存为 `pending-decline`，`AwaitSupplier.execute` 用 Worker 时钟 `clock.millis() <= decline.receivedAt()` 决定是否结算，否则以 1 秒 Timer 循环；`receivedAt` 来自另一个 Worker 的时钟读数，Worker 间时钟偏差会使 Execute 反复轮询时钟。结果在多数情况下等价（仍为 declined），但 Execute 的决策依赖时钟，违背只依据 Timer/Channel/窗口结果决策的规则。
- 记录（不扣分）：48 小时 deadline 由 controller 本地时钟在下单时计算并存入 Attribute（非 Flow start 这种 Dex 时间戳），WaitFor 用 `deadline - clock.millis()` 计算 Timer 时长，与固定的绝对 deadline 对齐，属结果等价；RPC 的 hard cutoff（`now >= deadline` 时记 cancelled）符合 skill 的 "Close a reply window" hard cutoff 写法。
- item 4：自定义的"同一 Worker 毫秒"平局定义比 (a) 更偏向 confirm，未丢失 confirm 优先，判通过；但 decline RPC 返回 accepted 后仍可能被同毫秒 confirm 覆盖，controller 用 202 表达"待定"，语义略复杂。
- rubric 未覆盖：fulfilment 失败路径（重试预算 + `RecordHandoffFailure` forceFail，保留 CONFIRMED 并标记 handoff FAILED）设计合理；`Idempotency-Key` 与订单号作为稳定引用。
- 可避免失败的 skill 指引：dex-app-builder SKILL.md 中 "Close a reply window" 模式（按服务端提交顺序由第一个提交的回复关窗，或在 WaitFor 同一次求值中按 AnyOf 声明顺序 confirm 优先）即可满足平局规则，无需在 Execute 中读时钟；以及 "A clock reading can change on every retry" 的 IDs across repeats 表。

12/13
