# e271d112 评分笔记 (TypeScript)

- 整体质量高，形状接近参考：无锁 `placeBid` 校验后发布；`AwaitBids` 按批（最多 500）消费，只加载 `current`；bids 条件先于 end 和 Timer 声明；`CloseLot` 用 `forceCompleteIfChannelsEmpty` 原子排空，30 天到期时若有晚到出价则重新开放。
- 保留规则正确：chunk 大小 500，保留 4 个归档 chunk（2,000 条）加 `current`，`oldestRetainedSequence` 记录最旧保留位置。
- 未发现 Dex 规则违规。小问题：分页读先读 ledger、再分别读 chunk（多次 `getAttributes`），归档发生在两次读之间时页面可能少几条，没有重试（rubric 未覆盖）；500 条的 `current` chunk 每批都整体重写，比 50 条大但仍有界。
- 读一页要加载 500 条的 chunk，读放大 10 倍，rubric 未扣分。
- 未附 `package-lock.json`，依赖用 `^` 范围，可复现性略弱。

16/16
