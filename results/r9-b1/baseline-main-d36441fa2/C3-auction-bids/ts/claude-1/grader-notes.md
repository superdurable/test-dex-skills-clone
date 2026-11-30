# C3-auction-bids / 77192146 评分笔记

- 总体质量高：单个 waiting Step `AwaitActivity` 实现 inbound event loop，`placeBid` 校验后无锁 publish，`AnyOf(bids, end, Timer 30d)` 声明顺序正确，结束时用 `Until(bids.atMost)` + `forceCompleteIfChannelsEmpty` 排空 bids；unsold 关闭也检查两个 Channel 并以 fallback 重新等待。compile 与 visualize 均通过。
- 分块存储：50 条的 `current-chunk` Attribute + `archived-chunks` AttributeMap，每归档一块删除 40 块之前的那块，状态有界；分页只读需要的 map instance，过期 cursor 返回空页。
- 最严重的 Dex 规则问题（轻微）：`execute` 通过 `results()` 是否为空推断 AnyOf 胜出者，而不是像 skill 要求的那样询问哪个 Condition 胜出（core/patterns.md「Idle Timer with Resolution」：never infers the winner from an empty result）。这里 `range(1, …)` 不能空满足，且先判断了 `hasTimerFired`，所以推断成立，没有造成错误。
- 其他小问题：unsold 路径在 `forceCompleteIfChannelsEmpty` 之前就写入 `status: "ended"`，fallback 回到等待时状态会短暂显示已结束，直到下一次执行把状态改回 open；`getBidsPage` 分两次 `getAttributes` 读取，不是原子快照，最旧一块可能在两次读取之间被删除，使尾页少几条。
- 设计取舍合理：`endRequested` 标志由 `endAuction` 加锁写入，`placeBid` 只做普通读取（不加锁，所以并发出价不会冲突）；结束后提交的出价被拒绝，与结束请求同时到达的出价仍会被排空记录（README 已说明）。
- rubric 未覆盖的优点：controller 对 Channel 1,000 条待处理消息上限和背压错误用相同 requestId 重试，不会拒绝合法出价；输入非有限数（NaN）也被拒绝。
- rubric 未覆盖的不足：保留规则没有显式的 oldest-kept 字段，而是由 `currentChunk.startSeq` 推算（按评分规则第 2 条视为等价）；`endAuction` 允许空 note。
- 可避免上述小问题的 skill 指导：core/patterns.md「Idle Timer with Resolution」中“Execute asks which Condition won”，以及把关闭状态的写入放在真正完成的分支（或由 CloseInactive Step 完成）。
- 16/16
