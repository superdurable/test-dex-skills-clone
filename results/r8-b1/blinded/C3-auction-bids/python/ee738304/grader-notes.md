# ee738304 / C3-auction-bids 评分笔记

- 整体质量高：place_bid 校验后只 publish 到 `bids` Channel、不加锁；`WatchLot` 是唯一消费者和唯一 history 写入者，`any_of(bids, close, Timer 30d)` 且 bids 声明在前；`FinishLot` 用 `force_complete_if_channels_empty(BIDS)` 回到 drain 路径；50 条一个 chunk 的 AttributeMap，只 load `current`，超过 40 个归档 chunk 删除最旧的并用 `BidLedger.oldest_retained` 记录。Timer 胜出时还检查 `BIDS.size`/`CLOSE.size`，避免已提交的 bid 被当作 unsold，处理细致。
- 最严重的 Dex 规则问题：`lot-state` 被 RPC `close_auction`（lot_flow.py:211-217，先读 status 再写）和 Step `FinishLot`（lot_flow.py:177-179）同时写，两边都没有 Attribute lock，`dexcli visualize` 也报了 `lock_requirement_not_declared`。窄窗口：Timer 分支已决定 UNSOLD 后 close RPC 提交，seller 被告知 accepted，随后 `FinishLot` 覆盖为 unsold，`close-requests` 里的消息被遗留；两个并发 close 也都会被接受。违反 skills `core/attribute.md` "Locks" 一节（racing read-modify-write 必须锁同一个 Attribute，或者让 RPC 只 publish、由 Step 决定状态）。
- 次要：分页 token 是相对当前 `total` 的 page 序号（house.py:110），翻页期间有新 bid 时页边界会漂移，导致重复或跳过；按 seq 或 chunk key 的游标更稳定。读 page 分两次 `get_attributes`（ledger 再 chunk），不是原子读，retention 恰好删除时可能少返回几条。
- `FinishLot` 和 place_bid 在 Execute/RPC 中用 `datetime.now()` 做展示时间戳，不影响序号或 WaitFor，可接受。
- rubric 漏掉的：没有一项检查 RPC 与 Step 并发写同一状态 Attribute 的锁问题（本解即有此问题却全部通过）；也没要求分页 token 在新 bid 到达时保持稳定。好的方面 rubric 也没奖励：Timer 胜出时重新检查队列、每页恰好 50 条（跨 chunk 拼接）。
- 若遵循 skills `core/attribute.md` 中 "Every writer that must be serialized declares the same lock" 以及 "RPC publishes its request ... the decision point is the deciding Execute" 的指导，就能避免 lot-state 的竞争写。

rubric_passed/rubric_total: 16/16
