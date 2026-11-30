# C5 supplier confirmation / run 38f282c3 评分笔记

- 总体质量高：编译与 `dexcli visualize` 通过（仅 2 个 `unused_resource` 警告，因 `OUTCOME`/`OUTCOME_NOTE` 在 helper `_record` 中写入）。一个等待 Step 用 `AnyOf(confirmations, declines, cancellations, Timer 48h)`，确认声明在前；buyer cancel 是同一 AnyOf 的第四个成员；fulfilment 在确认分支的 Step 中以 Flow ID 调用；结果同时写入 completion output 和 `OUTCOME` Attribute。
- 最严重的 Dex 规则问题：`AwaitSupplierAnswer.execute`（po_app/flow.py:100-107）从未调用 `context.has_timer_fired()`，而是在三个 Channel 都无 result 时推断"Timer 赢了"。在当前四成员 AnyOf 下逻辑等价，但这正是 skill `core/patterns.md:620`"Never treat 'no Channel result' as 'the deadline passed'" 和 rubric 第 2 条明确判 fail 的写法，且以后增删 Condition 时容易出错。
- rubric 没覆盖的优点：完整实现了 skill 的 "Close a reply window with an Attribute lock"（RPC 与 Execute 共锁 `answer-window`，`TakeLateAnswer` 处理 Timer 已触发但应答先提交的竞态，locked Execute 短重试预算）；Timer 带 `condition_id` 并用 `skip_timer` 测试截止分支而不缩短 48h；controller 对 `RpcLockConflictError` 有界退避重试、对已关闭 Flow 返回明确状态；fulfilment 失败走 `on_execute_failure_proceed_to` 记录状态。
- rubric 没覆盖的小问题：reply window 让确认与拒绝的"同时到达"实际由 RPC 拿锁先后决定，AnyOf 的声明顺序只在两条都已入队时才生效（skill 认可此设计，故第 4 条判过）；fulfilment 失败用 `force_complete` 但 outcome 仍为 confirmed，调用方需另读 `fulfilment-status`；`expire_now` 捕获宽泛的 `DexServiceError` 重试。
- 避免失败的 skill 指引：`references/core/patterns.md` 的 Decision with Deadline（"check which Condition fired"）以及 `references/python/primitives.md` 中 `if context.has_timer_fired():` 先判断 Timer 的示例。

rubric_passed/rubric_total: 12/13
