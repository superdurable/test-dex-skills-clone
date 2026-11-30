# d3a42d38 / C5-supplier-confirmation 评分说明

- 整体质量较好：一个等待 Step `AwaitSupplierAnswer` 用 `Wait.anyOf(confirmations, declines, buyerCancellations, Timer 48h)`，三个 RPC 在 `outcome` 锁下只检查结果并 publish，结果由加锁的 Execute 一次写入；确认后在不加锁的 `HandOverToFulfilment` 调 fulfilment，用 PO number 做 key，有重试和失败路由；controller 用 PO number 作 Flow ID，用 `getAttributes` 读结果。
- 最严重的 Dex 规则问题：`execute`（`PurchaseOrderFlow.java:122-153`）从不调用 `context.hasTimerFired()`，把三个 Channel 都没有 Condition result 当成到期（`:136`），item 2 因此 fail。
- 次要问题（rubric 没扣分）：RPC 只检查 `outcome` 是否已写，自己不关 window。所以在 wait 决定之后、Execute 拿锁之前，第二个回答也会得到 `accepted:true` 却不起作用，例如 decline 赢了以后才到的 confirm。这正是 skill「Close a reply window with an Attribute lock」描述的第二种竞态。item 4 按定义 (b)（声明顺序加上 Execute 先查 confirm）通过。
- Timer 分支读 `size/pendingMessages`，会接收 Timer 触发后、加锁 Execute 提交前才 commit 的回答。这和 skill control-structures.md:53 的 window 语义一致，所以 item 3 判 pass；但 window 是在 Execute 提交时关的，不是第一个回答关的，callers 拿到的 accepted 不一定可靠。
- visualize 报的 `locked_method_external_call` 把 SDK 的 `getConditionResults` 当成外部调用，是误报；真正的外部调用已经放在下一个不加锁的 Step。`start_input_unresolved` 只是输入类型在另一个文件里，不影响评分。
- services-log 显示 `hand_over` 只 applied 一次，没有重复 key。
- rubric 漏掉的点：没有检查 RPC 返回的 accepted 是否如实，也就是第二个回答被告知已接收却不决定结果。
- 可以避免失败的 skill 指引：Java primitives.md 和 step.md 里「Execute 先用 `context.hasTimerFired()` 判断 Timer，再读 Channel results」的示例；control-structures.md「Close a reply window」里第一个回答就在 RPC 中关 window，可以同时消掉 accepted 不准的问题。
- 12/13
