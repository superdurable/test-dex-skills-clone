# 7f252aa3 / C5-supplier-confirmation 评分笔记

- 整体：结构紧凑，compile 和 visualize 都通过。一个等待 Step（`AwaitSupplierAnswer`）用 `AnyOf(DECIDED, 48h Timer)` 等待；三个 RPC 和这个 Step 的 Execute 共用 `DECISION` 锁，实现了定义 (a) 的回复窗口。履约只在确认分支调用，completion output 区分 confirmed/declined/cancelled，controller 覆盖了全部动作，关闭后的调用也处理了。
- 最严重的 Dex 规则问题：RPC 直接决定并写入最终结果。`_decide`（purchase_order_flow.py:52-59）把 `Answer(CONFIRMED|DECLINED|CANCELLED, note)` 写进 `DECISION`，而 `DECIDED` Channel 只发 `None`，note 不经过 Channel。skills 定义 (a) 要求 reply RPC 只发布回复并改窗口标志，结果由等待 Step 的 Execute 决定并记录。按 rubric 第 1 项判 fail。
- 第 2 项判 pass：Execute 不检查 `HasTimerFired`，靠"锁内 DECISION 仍是 awaiting"推断超时。`DECIDED` 只和 `DECISION.set` 在同一 commit 发布，所以这个推断在这里成立，保证等价；但它违背了 skills 的"在 Execute 里检查哪个 Condition 触发"这条习惯，rubric 没有单独扣分。
- rubric 没覆盖的问题：加锁的 Execute 没有显式的短 retry budget（`StepOptions` 只设了 `execute_lock_attributes`），违反 patterns.md 的 "Close a reply window" 规则。持锁期间 RPC 会收到 lock conflict，controller 也没有对 lock conflict 做有限退避重试。
- rubric 没覆盖的问题：README 写"confirmation-wins rule is therefore only approximated"，把优先级说成近似，没有明确说明采用的是 commit order 定义 (a)；skills 要求"never drop it as unenforceable"并写明用的是哪种定义。代码实际实现了 (a)，所以第 4 项通过。
- rubric 没覆盖的问题：迟到或落败的调用拿到的是"已有结果"，不是明确的 "window closed"，调用方只能比较 outcome 才知道自己的回复没有被采纳。
- 好的一面：用 `skip_timer` 测超时分支，没有缩短业务期限；start 用稳定的 `request_id` 加 `ignore_already_started`。
- 能避免失败的 skills 指引：dex-app-builder SKILL.md 中 "Ranked events keep their business priority rule" 的 (a) 段（RPC 只改窗口标志，Execute 决定结果），以及 patterns.md 的 "Close a reply window with an Attribute lock"（reply 进 Channel，Execute 检查胜出的 Condition 和 size，并设短 retry budget）。

12/13
