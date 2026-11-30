# a07c9150 评分笔记

- 整体质量中上：结构符合 inbound event loop（PlaceBid 无锁 publish，Track 唯一消费者，AnyOf 中 bids 在前，Finish 用 ForceCompleteIfChannelsEmpty 排空），代码很精简。README 坦率列出已知缺陷。
- 唯一失分（第 7 项），也是最严重的 Dex 规则问题（违背选择性加载）：Track 用 `execute_load_attribute_map(&CHUNKS)` 每次出价都加载整个 map（最多 2,000 条），违背“追加只 load 当前块”。照 skill 的 Sequentially chunked AttributeMap 用 `execute_load_attribute_map_instance` 只 load 需要的 instance（这里归档写入根本不需要 load）即可避免。
- 第 8 项按 rule 2 通过：没有单独的 oldest 字段，但窗口固定、每次归档恰好删除一块，最旧位置可由 `Ledger.next` 准确推出。
- 读路径效率差：每条出价一次 `get_attributes`（一页最多 50 次往返），多次快照之间遇到删除可能缺页（README 已承认），但只读需要的块、游标稳定，不判失败。
- 状态问题（不计分）：Unsold 的 Finish 在排空回退时回到 Track(None) 重新开放 lot，但 `OUTCOME` 仍是 UnsoldInactivity，读者会看到 Running + Unsold 的矛盾状态。
- rubric 未覆盖的点：`dex:group` / `dex:explanation` 指令格式错误（缺 `group-id:`/`text:`）；Bid 不带 sequence 字段，序号靠位置推算。

15/16
