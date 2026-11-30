# C3-auction-bids / 87efdd65 评分笔记

- 总体：质量较高。bid RPC 无锁、只 publish 到 `bids`；`RecordBids` 用 `any_of(bids, close, Timer 30d)` 循环，只加载 `current` chunk，按 50 分块并删除 2,000 条之外的旧 chunk；`FinishLot` 用 `force_complete_if_channels_empty` 兜底。compile 和 visualize 都通过（3 个 warning）。
- 最严重的 Dex 规则问题：`end_auction` RPC 直接写 `lot-status` / `lot-outcome` / `lot-closing-note`（lot_flow.py:198-205），而 `RecordBids` 的 timer 分支（139-141）也写这两个 Attribute 但不拿锁。这违反 inbound-event-loop 的规则"RPC 只校验并 publish，不写 waiting Step 读写的 Attribute"，也违反 reply-window 的规则"所有 writer 都声明同一把锁"。visualize 的 `lock_requirement_not_declared` 指的就是这里。
- 竞态后果：Timer 赢了之后、Execute 提交之前，卖家结束拍卖时 RPC 返回 accepted，`lot-outcome` 的最终值取决于谁后提交，可能和运行结果 `LotResult(unsold)` 不一致，closing note 也可能挂在一个 unsold 的拍品上。
- 第二个问题：unsold 的收尾 `FinishLot` 只检查 `bids`，没有检查 `close`，fallback 也只做 drain，不重新打开等待。所以 Timer 赢之后才提交的出价会被记录，但拍品仍按 unsold 结束，没有按"每个新出价重新计时 30 天"处理（README 自己也承认）。skill 原文："The inactivity close also checks the resolution Channel ... its fallback reopens the wait"。
- 小问题：Execute 用 `bids` 为空来推断 close 赢了（147 行），skill 要求"never infers the winner from an empty result"。`DrainBids` 成了 `bids` 的第二个消费者；它与 `RecordBids` 串行执行，所以 item 3 仍判通过，但 skill 要求 fallback 回到 waiting Step。
- item 9 失败：分页用基于实时 `bid-count` 的偏移页码，没有稳定的 token，出价持续进来时往回翻页会出现重复。按 sequentially chunked AttributeMap 模式，把 chunk 索引当 token 即可避免。
- rubric 漏掉的点（坏）：没有一项覆盖 end RPC 与 Timer 之间的 Attribute 写竞态，也没有一项要求 inactivity close 重新打开等待。
- rubric 漏掉的点（好）：Python 用整数 cents 表示金额，避免浮点误差；controller 在调用前也做校验；demo 覆盖了并发、保留窗口和 unsold 路径。
- 如果遵守 patterns.md 的 Idle Timer with Resolution 规则（end RPC 只 publish，`OUTCOME` 只由 Step 写，`CloseInactive` 也检查 resolution Channel 并回到等待），就能避免上面的竞态和计时问题。

15/16
