# e75ec826 / C5-supplier-confirmation 评分备注

- 整体质量：较高。compile 和 visualize 都通过。Flow 完全按 baseline skill 的 Decision with Deadline 模式写：三个 RPC 共用 `response-window` 锁，第一个提交的动作关闭窗口；`AwaitAnswer` 用 `AnyOf(confirmations, declines, cancellations, Timer 48h)` 等待；Timer 先触发但已有被接受的回复时，交给 `TakeAdmittedAnswer` 处理。fulfilment 只在确认分支的 Step 里调用。结果存在 `outcome` Attribute 里，Client 用 `getAttributes` 读取。
- 最严重的 Dex 规则问题：`PurchaseOrderController.java:17-19` 没有捕获 `FlowNotActiveOrNotFoundException`。Flow 结束后再来的回复或取消会把异常直接抛给调用方，没有报告成 "already closed"。Flow 里返回 `"closed"` 的分支只覆盖“已决定但 run 还没结束”这一小段时间。
- 其他小问题：完成输出对 declined 和 cancelled 都是 `"closed"`，`"confirmed"` 也在 fulfilment 之前写进 `outcome`。三种结果靠 Attribute 区分，所以第 6 项仍算通过。
- rubric 没覆盖到的（偏中性）：rubric 是按 reference 写的（RPC 只 publish，Timer 优先）。solution 用的是 skill 推荐的窗口锁，所以：(1) 两个回复几乎不可能同时 ready，第 4 项的“确认优先”只在同一次 evaluation 时生效，实际上由先提交的 RPC 决定；(2) Timer 已触发、但 Execute 拿到锁之前提交的回复仍然胜出（README 写明了这一点）。按评分规则第 5 条，以 skill 规则为准，第 2 项和第 4 项判通过。
- rubric 没覆盖到的（加分）：start 用确定性的 requestId 加 `ignoreAlreadyStarted`；note 有长度校验；README 写清楚了边界假设；有 smoke 测试，并用 `skipTimer` 验证了 deadline 分支。
- 避免失败的 skill 指引：`references/java/error-handling.md` 的 "Closed-Flow races"，示例 `catch (FlowNotActiveOrNotFoundException ...)` 后读取领域状态再回报。照做就能通过第 9 项。

12/13
