# cafc74e4 / C3-auction-bids 评分笔记

- 整体质量高：编译和 `dexcli visualize` 都通过（只有 `bid-log`/`bid-chunks` 经 helper 访问产生的 2 个 `unused_resource` warning）。`PlaceBid` 不加锁，只校验后 publish 到 `lot-bids`；`ReceiveBids` 用 `AnyOf(end, bids, Timer 30d)` 循环；bid 历史放在 50 条一块的 AttributeMap 里，保留 40 个归档块加 `current`；controller 用 Client 读 Attribute 和 map instance 分页。
- 与 rubric 机制不同但等价的地方：`AnyOf` 把 end Condition 放在 bids 前面（flow.rs:280-282），由 `CloseLot` 先排空所有待处理 bid，再用 `force_complete_if_channels_empty([BIDS.when_empty()])` 完成。skills `patterns.md` 明确允许"顺序必须不同时，先 drain 再 resolve"，并且 `PlaceBid` 在 `lot-ending` 设置后就拒绝新 bid，因此判第 5 项通过。第 3 项同理：`CloseLot` 也消费 Channel、写历史，但 Step 串行执行，顺序和不丢失都成立。
- 最严重的 Dex 规则问题：没有违规。轻微的设计瑕疵：timer 赢了之后，如果 `CloseLot` 在 force-complete 回退时发现有新 bid，就把已提交的 `Unsold` 改回 `Open`（flow.rs:330-339），中间有一小段时间状态显示 unsold，且这段时间里的 bid 会被拒绝。另外 bid 历史有两个写入者（`ReceiveBids` 和 `CloseLot`），不如单一写入者简单。
- rubric 没覆盖的好的方面：金额用整数 cents；分页读同时读 `current` 和最新块的归档 key，能处理两次 Client 读之间块刚好滚动的竞态；start 用稳定的 request ID。
- rubric 没覆盖的坏的方面：`expire_inactivity_for_test` 靠猜 execution number 逐个尝试 `skip_timer`，很脆弱（只是测试辅助）。`lot_view` 和 `bids_page` 分别调用 Client，不是一次快照。分页窗口没有和块边界对齐，旧页也会多读 `current`。
- 能避免上面瑕疵的 skill 指引：`patterns.md` 中"reply Channel 声明在 resolution Channel 前面"那条，照做就不需要在 `CloseLot` 里 drain，也就只有一个写入者；`step.md`"Timer 赢了之后 Execute 重新检查 Channel 看到的是第一次快照"那条，有助于确定 unsold 的判定边界，不必再把状态改回 open。

16/16
