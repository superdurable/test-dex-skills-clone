# a1452905 / C5-supplier-confirmation 评分备注

- 总体：Java 实现可编译、`dexcli visualize` 通过（仅 1 个 `unused_resource` 警告：`placedOrder`）。等待结构正确：单个 `AwaitSupplierAnswer` 用 `Wait.anyOf(decisionReady.forOne(), Timer 48h)`，三个 RPC 与决策 Execute 共享 `outcome` 锁，Execute 有短 retry 预算且不做外部调用；Controller 的 start、RPC、读取和关闭后处理都完整。
- 最严重的 Dex 规则问题：RPC 自己写最终结果。`confirmOrder`（line 107）和 `cancelOrder`（line 84）直接 `outcome.set(...)`，note 只存进 Attribute，`decisionReady` 只发固定字符串。这违反 skill 的 "RPCs only publish"（SKILL.md:248、patterns.md:515）。`outcome` 同时充当 reply window 和最终结果，所以不属于 window flag 例外。item 1 和 item 11 因此失败。
- item 4 通过但设计偏离常规：用 Worker 时钟的同一毫秒定义"同时"，decline 先记为 provisional，`FinalizeDecline` 用整秒 Timer 拖约 1 秒再定案。它保留了定义 (a) 的保证，又额外让同毫秒的 confirm 胜出。这个机制依赖多个 Worker 时钟一致，比 skill 的单一 window flag 复杂很多。
- rubric 没覆盖的风险：`pendingDecline` 在 RPC 和两个决策 Execute 里读写，却不在锁集合里，只靠所有写入方都持有 `outcome` 锁来串行化（core/step.md:142 提醒未锁定的值可能过期）；README 说明了时钟语义和保留期，这一点做得好。
- rubric 没覆盖的问题：cancel 在 decline 处于 provisional 阶段时也被拒绝；用户读状态会看到中间态 `REPLY_RECEIVED`。
- 改进依据：照 patterns.md:723 "Close a reply window with an Attribute lock" 做即可避免 item 1/11 的失败：RPC 只发布带 note 的 Channel 消息并设置 window flag，由加锁的 Execute 根据胜出的 Condition 决定 confirmed/declined/cancelled 并写 outcome。confirm 优先可以用 confirm Channel 先声明（定义 b）或 commit order（定义 a）实现，不需要毫秒时钟。

11/13
