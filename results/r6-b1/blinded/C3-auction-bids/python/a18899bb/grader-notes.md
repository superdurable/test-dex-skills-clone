# a18899bb / C3-auction-bids 评分笔记

- 整体质量高：完整套用 inbound event loop 模式。`place_bid` 只校验并 publish 到 `BIDS`，无锁；`AwaitAuction` 是唯一消费者和唯一写者，`any_of(BIDS, CLOSES, Timer(30d))` 中 bid 先声明；`CloseAuction` 和 `ExpireAuction` 都用 `force_complete_if_channels_empty` 兜底，`ExpireAuction` 还检查 `CLOSES`。compile 和 visualize 都通过，controller 用到的 SDK 1.45.17 API 签名已核对存在。
- 分块存储：`CURRENT`（小于 50 条）加 `PAGES` AttributeMap，归档时删除 40 块之前的块，总量有界；读路径只读需要的 map instance，被删的 cursor 给出清晰的 `CursorExpired`。
- 没有明显违反 Dex 规则的地方。小问题有三个：
  1. `ExpireAuction`（auction.py:101）在空检查之前就写了 `OUTCOME=unsold_inactive`。走 fallback 重新开放后，这个值会残留在运行中的 Flow 上。controller 只在 COMPLETED 时展示 outcome，所以用户看不到，但 Attribute 本身会误导直接读它的人。
  2. `AwaitAuction.execute` 按 Channel 结果是否为空判断谁赢，最后才查 `has_timer_fired`。skill 要求“问哪个 Condition 赢了”。因为只有赢家消费，这里行为正确。
  3. 金额改用整数 cents，不是题目说的美元，但有说明。
- rubric 没覆盖到的好处：controller 的每次 start、bid、close 都带 request ID 可安全重试；结束后的 bid 会被翻译成业务拒绝；“最旧保留块”不单独存字段，而是从 `COUNT` 推导，同样有效（item 8 按等价机制给过）。
- rubric 没覆盖到的风险：上面第 1 条的残留 outcome。按 skill 的 Drain an external Channel 写法，把 outcome 写在确认完成之后，或在 fallback 路径上清掉它，就能避免。
- 结果：16/16
