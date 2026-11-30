# C3-auction-bids / 8386df59 评分笔记

- 整体质量较高：bid RPC 只校验并 publish 到 `bids` Channel，不加锁；`CollectBids` 是等待 Step，`AnyOf(bids, end-requests, Timer)` 顺序正确，`has_timer_fired()` 走 unsold 分支，并且在 Timer 分支检查仍有 pending bid 时回到自身；`DrainAndClose` 用 `force_complete_if_channels_empty` 排空 bids 后才结束。
- 最严重的 Dex 规则问题：两个 Step 都用 `execute_load_attribute_maps=(BID_CHUNKS,)` 加载整个 AttributeMap（`auction/lot_flow.py:144,171`），每次追加都读入约 41 个 chunk / 2,000 条 bid，只是为了 `get_all_instance_keys` 判断 key 是否存在和枚举删除。违反 skill「已知 key 时选择具体 instance，只有需要枚举时才加载整个 map」（`references/core/step.md`、`attribute.md`）。第 7 项因此失败。
- 若按 skill 做：在 `LotState` 里记录 current chunk 和 oldest kept chunk，用 `execute_load_attribute_map_instances=(BID_CHUNKS.load(key),)` 只加载当前 chunk，删除时按状态里的下标直接 `delete`，无需枚举整个 map。
- 第 8 项通过：保留规则由 `bid_count - 2000` 推出，没有单独的 oldest-kept 字段，但上界相同。
- rubric 没覆盖的优点：controller 为每个 bid 固定 `request_id` 防止重试重复记录；遇到 `maxChannelMessages` 时退避重试，避免突发时拒绝有效 bid；读页时比对 `bid_count` 保证页面一致。
- rubric 没覆盖的小问题：`DrainAndClose` 是 bids 的第二个写入者（与 `CollectBids` 串行，无竞争）；unsold 结束后 drain 中可能记录少量 bid，而状态仍是 unsold（极端边界）；controller 在客户端重复校验，属冗余但无害。
- 客观检查：compile pass，visualize pass（1 个 warning：`bid-chunks` 无直接访问，因读写都经过 helper `_append`）。

15/16
