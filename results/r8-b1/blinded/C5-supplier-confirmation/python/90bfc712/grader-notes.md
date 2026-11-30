# 90bfc712 / C5-supplier-confirmation 评分备注

- 总体质量较高：单个等待 Step 用 `Wait.any_of` 竞争 confirmations、declines、buyer_cancellations 和以 `flow_started_at + 48h` 为准的 durable Timer；`decide()` 先查 `has_timer_fired()`；fulfilment 放在确认分支的独立 Step；结果同时写进 completion output 和 `outcome` Attribute；controller 用 Flow ID、`invoke_rpc`、`wait_for_flow`、`get_attributes`，也处理了 Flow 关闭后的 RPC。compile 和 visualize 都通过。
- 最严重的 Dex 规则问题：buyer `cancel` RPC（purchase_order.py:205-216）自己写最终 `OUTCOME=CANCELLED`，等待 Step 的 Execute 只是读这个值然后路由，不是根据 cancel Condition 做决定。违反 SKILL.md 中 Decision with Deadline 的 "RPCs only publish"，也违反 patterns.md "Actions or state changes in an RPC" 反模式。因为有共享的 `OUTCOME.lock()`，功能上没有竞态，但按 rubric 第 11 项判为不通过。
- 次要偏差：confirm/decline 额外写 `supplier_replies`（REPLIES），Execute 在 Timer 分支读它的 `first`。它在共享锁下读写，作用相当于 skill 里 Timer 分支的 Channel size 检查，所以第 1 和第 12 项判通过。但它不是单答 reply window：第二个答复也会返回 "recorded"，实际上不起决定作用（skill 的 "Close a reply window" 小节专门讲了这个 race）。
- RPC 用 worker 的 `datetime.now()` 和 48h 截止时间比较来决定是否接受，可能和 server Timer 有时钟偏差；不过 OUTCOME 锁保证结果只决定一次，影响很小。
- rubric 没覆盖的地方：好的一面是 locked Execute 设了很短的 retry budget、SYNC durability、副作用放到下一个 Step，并且 README 写清了 "same moment" 用的是定义 (b)。不好的一面是 rubric 不检查 "第二个答复也被告知 recorded" 这种误导性回执，而这正是 skill 要求用 reply window 解决的问题。
- 如果按 skill 的 Decision with Deadline 骨架做（RPC 只 publish，或只写一个关窗 flag；Execute 在锁内根据胜出的 Condition 决定 cancelled），第 11 项就能通过，第二答复的回执也会如实返回 "window closed"。
- rubric_passed/rubric_total: 12/13
