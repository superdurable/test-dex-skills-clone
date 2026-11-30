# 5d488831 C5-supplier-confirmation 评分备注

- 总体：结构干净，编译和 `dexcli visualize` 都通过；单个等待 Step 用 `AnyOf(DECIDED.for_one(), Timer 48h)`，所有回复 RPC 是 transactional 且锁 `OUTCOME`，Execute 共享同一把锁、有短 retry budget、不做外部调用；controller 覆盖 start、confirm、decline、cancel、读 Attribute、`wait_for_flow`，关闭后的 RPC 也能报告。
- 最严重的 Dex 规则问题：RPC 直接决定并写入最终结果。`_decide`（flow.py:145-155）在 RPC 里写 `OUTCOME`、`OUTCOME_REASON`、`OUTCOME_NOTE`，note 不经 Channel，`DECIDED` 只是无数据的唤醒；等待 Step 的 Execute 只按 RPC 已定的结果路由。skills 定义 (a) 要求 RPC 只发布回复并只改 window flag，由 Execute 决定并记录结果。因此第 1、11 项不通过。
- 优先级：按定义 (a) commit 顺序实现，docstring 和 README 说明了这一假设；README 说"无法在 commit 顺序之外保证 confirmation 胜出"，但代码确实实现了 (a)，第 4 项通过。
- 第 2 项判为通过属于边界情况：Execute 没有检查 `HasTimerFired`，而是在锁内读 `OUTCOME` 是否为空来推断 Timer 胜出。因为锁和同一 commit 的 publish 保证这一推断成立，按"不同机制、同等保证"给过。
- rubric 没覆盖的优点：fulfilment 失败走 `on_execute_failure_proceed_to(RecordHandoffFailure)`，订单仍为 confirmed 并记录 `fulfilment_status`；note 长度校验；`StartFlowOptions(request_id, ignore_already_started)` 让重复下单幂等；Timer 测试用 `skip_timer` 而不是缩短业务时长（`TimerId(condition_index=0)` 是否对应 AnyOf 中第 2 个 Condition 未验证，不计分）。
- rubric 没覆盖的缺点：所有回复都抢 Attribute 锁，并发回复会遇到 lock conflict，需要客户端重试（controller 已做有界重试）；skills 里"Why not write the transcript from the RPC"正是指出这种代价。
- 能避免失败的 skills 指引：dex-app-builder/SKILL.md "Ranked events keep their business priority rule" 中定义 (a) 的"The reply RPC publishes the reply and changes only the window flag... the waiting Step's Execute decides the outcome and records it"，以及 references/core/patterns.md "Close a reply window with an Attribute lock" 的 skeleton（RPC 发布回复到 Channel 并关 window，Execute 检查哪个 Condition 胜出）。
- 11/13
