# f44289cf 评分笔记

- 整体质量高：inbound event loop 完整（PlaceBid 校验后无锁 publish，AwaitAuction 唯一消费者，AnyOf 中 bids 在前，Finalize 用 ForceCompleteIfChannelsEmpty 排空），chunk 布局与 skill 模式一致（只 load `current`，定宽 first-sequence key）。
- 第 8 项按 rule 2 通过：没有单独的 oldest 字段，但窗口固定、每次归档恰好删除一块，控制器由 `next_sequence` 准确推出最旧保留块。
- 读路径：一次 `get_attributes` 读 state 和请求的块，token 是块起点；过期 token 返回明确错误。最新页是 `current`，可能少于 50 条（与参考答案相同）。
- 没有发现 Dex 规则违规。
- 状态问题（不计分）：Finalize 在排空回退前先写入 ending，排空时 `state.ending = None` 再重写；Unsold 回退时 lot 会重新开放。README 已说明。
- rubric 未覆盖的点：README 清楚说明了排空语义、游标过期和 Timer 从处理时刻起算的限制。

16/16
