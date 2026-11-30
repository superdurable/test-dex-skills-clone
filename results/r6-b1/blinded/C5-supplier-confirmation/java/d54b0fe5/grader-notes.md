# d54b0fe5 / C5-supplier-confirmation 评分笔记

- 整体质量：中上。编译和 `dexcli visualize` 通过（2 个 `start_input_unresolved` warning，只是 Start input 类型在别的文件）。设计是 skills 里 "Close a reply window with an Attribute lock" 的变体：两个 transactional RPC 和 Timer 分支在 `resolution` Attribute lock 下只写一次结果，`resolved` Channel 只做唤醒。Execute 有显式的短重试预算，fulfilment 在确认分支的 Step 里、按 PO ID 幂等，buyer cancel 走同一个 `AnyOf`，没有用 StopFlow。controller 用确定性的 Flow ID、RPC stub，处理了 Flow 已关闭的情况，状态读 Attribute。
- 最严重的 Dex 规则问题：`AwaitSupplierAnswer.execute`（PurchaseOrderFlow.java:89-95）从不调用 `hasTimerFired`，把 "`resolution` 为空" 当成超时。这正是 core/patterns.md:423 禁止的 "从空结果推断胜者"。现在不出错，只是因为每个 publish 到 `resolved` 的地方恰好都同时写了 Attribute，靠的是隐含不变式。
- 业务缺口：用一个 lock 和一个 Channel 收确认和拒绝，"同时到达时确认优先" 没有实现（item 4）。先拿到 lock 的赢，README 也明说 "first committed decides"，等于忽略了这条需求。
- rubric 没覆盖到的：(+) 先到先得 + "window closed" 回执能如实告诉晚到的调用方结果，Timer 触发到 locked Execute 之间晚到的答复也会被如实采纳，和 skills 的 window 语义一致。(+) lock conflict 有有界退避重试。(-) controller 有 `expire-deadline` 测试端点，但正式的 outcome 读取没用 `waitForFlow`（有 `await()` 方法但没接上）。(-) Channel 发的是 outcome 字符串，note 只存在 Attribute 里。
- item 1/11/12 按等价替代方案判 pass：RPC 写的是加锁的 Attribute，没有竞态。item 12 和 item 2 是同一个偏差，只在 item 2 扣分。
- 能避免失败的 skills 指引：core/patterns.md "Decision with Deadline"，确认和拒绝各用一个 Channel，按业务优先级声明（确认在前），Execute 先查 `hasTimerFired` 再查哪个 Channel 有结果。如果要 window lock，就按 "Close a reply window" 只锁一个 window 标志，路由仍然根据赢的 Condition 和 Channel size 来决定，不根据 Attribute 里的结论。
- 得分：11/13
