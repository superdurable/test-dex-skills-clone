# 69a54510 / C3-auction-bids 评分说明

- 整体质量较好：`place_bid` 不加锁，校验后只 publish 到 `bids` Channel；`Collect` 用 `AnyOf(bids, close-requests, Timer 30d)` 构成入站事件循环，每次回到自身都会重新注册 Timer；`Drain` 用 `force_complete_if_channels_empty` 收完剩余的出价；保留策略会删除 2,000 条之前的整块 chunk；controller 全部通过 Client 调用。
- 最严重的 Dex 规则问题：`Collect`、`Drain` 和 `get_bids_page` 都用 `execute_load_attribute_maps` / `load_attribute_maps` 全量加载 `bid-chunks`，每次执行都要读约 2,050 条出价。追加和分页本应只加载当前 chunk 或该页需要的 chunk（`execute_load_attribute_map_instances` / `load_attribute_map_instances`）。第 7、9 项因此不通过。
- 第 9 项另有一个问题：页码是相对当前总数的偏移量，新出价进来后旧页会整体移位，不是稳定的翻页 token。
- 客观检查：compile 通过，`dexcli visualize` 失败。两个 Step 缺 `dex:explanation` 和 `dex:group`，另外 `lot-status` / `lot-end-kind` 由 RPC 和 Step 同时写入，有 `lock_requirement_not_declared` 警告。rubric 没有覆盖这两点。
- rubric 没覆盖的设计点（中性）：结束状态由 `end_auction` RPC 在锁内直接写入，Flow 只负责收尾，这样能立即拒绝结束后的出价，做法合理。边缘情况：卖家结束后如果 30 天 Timer 先触发，completion output 会写成 unsold，但 `lot-end-kind` 仍是 closed_by_seller，两者不一致。
- rubric 没覆盖的缺点：`Drain` 也消费 `bids` 并写历史，和 `Collect` 是两个写入者。两者按顺序执行，不会并发，所以第 3 项判通过。
- 按 skill 可以避免的失败：遵循 Sequentially chunked AttributeMap 模式（`flow-shapes-and-state.md`）的"只加载当前 chunk 实例"，以及分页读取只加载请求的实例，就能通过第 7、9 项；按 FDG 2.0 规则给每个 Step 写 `dex:group` 和 `dex:explanation`，就能通过 visualize。

rubric_passed/rubric_total: 14/16
