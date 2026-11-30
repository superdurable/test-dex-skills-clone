# 5f0138e2 评分笔记

- 整体质量高：标准 inbound event loop（PlaceBid 校验后无锁 publish，AwaitActivity 唯一消费者兼唯一写者），bids 先于 closing notes 声明，结束用 ForceCompleteIfChannelsEmpty 排空。
- 历史为 sequentially chunked AttributeMap：只 load `current`，满 50 条归档，按批计算保留窗口，只删除确实存在的旧块，并跳过一批内就已过期的块；`LotState.oldest_chunk` 记录最旧保留块。
- 读路径：一次 `get_attributes` 读取 state、`current` 和最多两个归档块，得到一致快照，before-sequence 游标稳定；被删除区间返回空页。
- 没有发现 Dex 规则违规。
- rubric 未覆盖的点：PlaceBid 读取 Step 写的 `LOT_STATE` 来拒绝已结束 lot 的出价（只读，不加锁，可接受）；有 `skip_inactivity_timer` 测试钩子；有 integration test 文件。
- Timer 触发后才到的出价会被记录，lot 仍以 Unsold 结束（参考答案 Unsold 不排空，此处与参考不同；不计分）。

16/16
