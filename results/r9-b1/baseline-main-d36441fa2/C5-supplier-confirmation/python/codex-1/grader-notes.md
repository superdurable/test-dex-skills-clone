# 61ba8069 C5-supplier-confirmation 评分说明

- 总体质量高：单个 `AwaitSupplierReply` 用 `AnyOf(confirm, decline, cancel, Timer)` 等待，Execute 先查 `has_timer_fired` 再按确认、拒绝、取消的顺序取 Channel 结果，属于定义 (b)；README 写明了同一时刻的定义。
- RPC 和 Execute 共享 `OUTCOME` 锁，RPC 只在 `OUTCOME` 未设且未过 48 小时时 publish，自身不写结果；fulfilment 只在确认分支的 Step 中调用，用稳定的 order_id。
- Timer 获胜时 Execute 用 `pending_messages` 接纳截止前已入队的回复（仍按确认优先），代码注释和 README 都说明了这一点，符合 skill 对 "Timer wins and Execute re-checks the Channels" 的要求。
- 最严重的 Dex 规则问题（不扣分）：`wait_for`（purchase_order.py:70-71）用 `flow_started_at + 48h - datetime.now()` 重新推算剩余时间来设 Timer，违反 SKILL.md "Never re-derive the remaining time from a stored timestamp" 的指引；因为它是起始 Step，行为等价于 48h Timer，结果正确，但应直接写 `Timer.by_duration(RESPONSE_WINDOW)`。
- 次要：RPC 的截止检查用 Worker 时钟，Timer 用服务端时钟，两者存在时钟偏差时，截止边界附近的回复可能在 Timer 触发后仍被接纳并改变结果（窗口仅为时钟偏差量）。
- 次要：controller 在 RPC 返回 "deadline-passed" 后仍调用 `wait()`，若 Flow 尚未结束会 10 秒超时后以 TimeoutError 退出；RPC 的返回值（received/resolved/deadline-passed）没有回报给调用方。
- rubric 未覆盖的：Timer 时长推算方式、RPC 返回值是否展示给调用方、跨时钟的截止判定。
- 若遵循 SKILL.md "Deadlines that trigger work are durable Timers" 一条（用新的完整 Timer，不推算剩余时间），即可避免上述主要问题。

13/13
