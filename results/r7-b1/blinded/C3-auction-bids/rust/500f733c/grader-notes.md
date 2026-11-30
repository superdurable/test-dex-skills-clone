# C3-auction-bids / 500f733c 评分说明

- 整体质量：设计正确、紧凑。RPC 只做校验并 publish 到 `bids`/`closes`，不加锁；`AwaitAuction` 用 `any_of(bids, closes, Timer 30d)` 循环回自身，AttributeMap 按 50 条分块且只加载 `current`，归档时删除 `first-2000` 的整块，状态有界。compile 和 visualize 都通过。
- 结束路径处理得比参考答案更细：卖家结束用 `force_complete_if_channels_empty([BIDS.when_empty()])`，回退到 `DrainAuction`；超时结束同时检查 `bids` 和 `closes` 两个 Channel，所以 Timer 按 canonical order 抢先时也不会丢 bid。
- 最严重的 Dex 规则问题：没有明显违规。
- 次要问题 1：追加逻辑在 `AwaitAuction` 和 `DrainAuction` 里写了两份（flow.rs:94-109 与 167-182），bid 历史有两个写入者。因为同一时刻只有一个 Step 在运行，不会有竞争，按等价设计判为通过。
- 次要问题 2：分页（main.rs:104-117）每条 bid 都单独调用一次 `get_attributes`，同一个 chunk 一页最多会被读 50 次；几次读取之间没有一致快照，可能和 retention 竞争（README 已说明）。
- 次要问题 3：保留下来的最旧 chunk 由 `count` 推算，没有单独的状态字段；超时结束时会先写入 `ended`，再回退到等待，状态可能短暂显示已结束（README 已说明，参考答案的卖家路径也一样）。
- rubric 没覆盖到的：controller 没有显式输出下一页 token，需要调用方把本页最旧的 `sequence` 作为 BEFORE 传回；bid 的 RPC 结果未知时重试会重复记录 bid（prompt 没有要求去重）。
- 对应的 skill 指引：inbound-event-loop 规定只有一个等待 Step 消费并写入；按这条把 drain 写成回到 `AwaitAuction`（参考答案的做法），就不会有重复的追加代码。分页按 chunk 读取，并在一次 `get_attributes` 里同时读状态和 chunk，就能消除重复读取和不一致。

16/16
