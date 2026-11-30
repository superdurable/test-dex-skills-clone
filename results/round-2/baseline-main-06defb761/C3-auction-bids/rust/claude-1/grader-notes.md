# 5bae67cf 评分笔记

- 整体质量高：PlaceBid 无锁 publish，AwaitBids 唯一消费者兼唯一写者，bids 在 AnyOf 中先声明，结束时 ForceCompleteIfChannelsEmpty 排空。
- 历史布局：`HISTORY_TAIL` 普通 Attribute 存未满的尾块，满 50 条封存到 `HISTORY_CHUNKS`，按整块删除超出 2,000 条的部分，`oldest_chunk` 记录最旧块；按 rule 2 视为与 `current` instance 等价。
- 唯一失分（第 9 项）：分页 token 是相对最新出价的页号（offset），`plan_page` 每次用当前 `recorded` 重算；竞拍活跃时翻到下一页会重复上一页的出价，出价速度足够快时甚至无法往前翻。skill 的 Sequentially chunked AttributeMap 模式用定宽归档 key 作为 page token，照做即可避免。
- 读路径先读 stats 再读 chunk，用重试处理两次读取之间的变化，复杂度偏高。
- rubric 未覆盖的点：Step 缺少 `dex:group` / `dex:explanation` 指令；`END_REQUESTED` 由 RPC 无锁写入，PlaceBid 读取它来拒绝结束后的出价（业务上合理，但出价仍靠排空保证不丢）。
- 控制器本地也做了校验，并且仍然把 RPC 返回的拒绝原因传给调用方。
- Timer 触发后才到的出价会被记录，lot 仍以 Unsold 结束（参考答案 Unsold 不排空，此处与参考不同；不计分）。
- 没有 Dex 规则违规；失分来自分页设计。

15/16
