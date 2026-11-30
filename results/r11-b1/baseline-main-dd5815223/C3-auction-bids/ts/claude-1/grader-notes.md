# 0fec9758 / C3-auction-bids 评分笔记

- 总体质量高：单个 Step `CollectBids` 实现 inbound event loop，`placeBid` 无锁校验后 publish，Step 是 `bids` 唯一消费者和 `bid-chunks` 唯一写者；`AnyOf` 中 bids 先于 end-requests，关闭时 `forceCompleteIfChannelsEmpty(bids)`；30 天 Timer 每次 `goTo` 重新注册，`hasTimerFired` 决定 unsold；50 条一块的 AttributeMap，只加载 `current`，归档时删除 40 块之前的块。compile 与 visualize 均通过。
- 最严重的 Dex 规则问题：`endAuction` RPC（src/lot-flow.ts:125-133）带锁直接写 `lot-state`，而等待 Step 在 `executeLockAttributes` 中锁并读取同一 Attribute（line 54）。违反 Idle Timer with Resolution 规则“RPC 只校验并 publish，不写等待 Step 读取或锁定的 Attribute”。后果：每次处理一批 bid 时卖家结束拍卖都可能 `RpcLockConflictError`，controller 只重试 20 次约 1 秒后抛出（controller.ts:113）。这是不同机制且没有 Channel 方案的同等保证，按规则 2 和 5 判第 4 项未通过。
- 次要问题：Execute 没有判断 end Condition 是否获胜，而是从 `lot-state` 推断结束（line 91），偏离“Execute asks which Condition won”的规则；当前因锁保证了一致性，行为仍正确。
- 分页 token 是相对于最新出价的页号，活跃竞价时向后翻页会看到重复出价（不会漏），rubric 未覆盖；参考答案用按块对齐的 token 更稳定。
- oldest kept chunk 不是存储字段，而是由 `bid-count` 推导（controller.ts:147-148），等价，按规则 2 判通过。
- Timer 与 bid 同时就绪时 Timer 先选中，会以 unsold 结束但仍记录竞态中的 bid（`forceCompleteIfChannelsEmpty` 回流）；参考答案同样如此，rubric 未覆盖。
- rubric 遗漏：第 4 项的“or otherwise reaches the waiting Step”过宽，没明确禁止 end RPC 写等待 Step 锁定的 Attribute；也未要求分页 token 在新出价下稳定。
- 若遵循 skills `references/core/patterns.md` “Idle Timer with Resolution”：把 note 通过 `end-requests` Channel 传给 Step、由结束 Step 写 `lot-state`，即可避免锁冲突和推断获胜条件的问题。

15/16
