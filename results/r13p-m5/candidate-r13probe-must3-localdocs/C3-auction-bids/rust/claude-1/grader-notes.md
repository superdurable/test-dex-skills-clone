# 948daf9a / C3-auction-bids 评分笔记

- 总体质量高：bid/end RPC 只做校验和 publish，无锁；单一 `ConsumeEvents` Step 按 Channel 顺序写入分块 AttributeMap（50/块，保留 40 块 + current，删除最旧块），30 天 Timer 每轮重新注册，`has_any_timer_fired` 决定 unsold；controller 用 Client `get_attributes` 分页读取，带 `before_seq` 游标和稳定 request ID。
- 最严重的 Dex 规则问题：拍卖结束（卖家结束或 unsold）后 run 永不完成，Step 以 `Wait::until(EVENTS.at_least(1))` 无限等待（src/flow.rs:185-188），也没有 Flow timeout。skill `core/step.md` 写明 "When the Flow should close after its last branch, end that branch with a completing decision. A Flow that must not wait forever needs a Flow timeout."，因此第 4 项失败。
- 第 5 项用替代机制通过：bid 和 End 放同一个 Channel，FIFO 保证结束前的 bid 先记录；结束后继续消费并发到达的 bid，不丢失。但若改为结束 Step 用 `ForceCompleteIfChannelsEmpty`（`core/channel.md` "Drain channels"）即可同时满足排空和完成。
- rubric 未覆盖的好处：controller 对 Channel 满（ResourceExhausted）带同一 request ID 退避重试，避免在突发时拒绝合法 bid；分页处理了读取期间块移动的一致性重试。
- rubric 未覆盖的问题：README 以"保留结果不受关闭 run 的 retention 影响"为由让 run 永久保持 open，这会让每个已结束的 lot 永久占用一个运行中的 run；正确做法是完成 run 并用 Attribute Store sync 或应用数据库保存长期结果（`core/attribute.md` 关于 Attribute 生命周期）。`lot-title` Attribute 未被直接访问（visualize warning）。
- 单 Channel 合并 bids/endRequests 不影响第 16 项（schema 声明齐全）。

15/16
