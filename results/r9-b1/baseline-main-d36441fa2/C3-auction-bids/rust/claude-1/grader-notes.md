# C3-auction-bids / f6404df6 评分笔记

- 整体质量高：`PlaceBid` 无锁校验后发布到 `incoming-bids`，`AcceptBids` 单写者按 Channel 顺序追加到分块 `AttributeMap`（只加载 `current`），`AnyOf(bids, end, Timer 30 天)` 且 bids 先声明；`CloseLot` 用 `force_complete_if_channels_empty` 并回落到 `DrainBids`，保留 40 个归档块并删除旧块、`Ledger.oldest_chunk` 记录最旧块。controller 用 Client start/RPC/`get_attributes`，编译与 visualize 均通过。
- 最严重的 Dex 规则问题：`GET_BID_PAGE.load_attribute_map(&CHUNKS)`（`src/lot.rs:146`）每次读一页都加载整个 map（最多 41 块、约 2,050 条），违反 skill 中"read only the requested page, never the whole map"。Rust 可以用 `invoke_rpc_with_options` + `RpcInvokeOptions::load_attribute_map_instance` 按页只加载所需块，或用 Client 读单个实例。
- 第 9 项附带问题：分页 token 是页码偏移（`src/lot.rs:180`），竞拍进行中新出价会让页码整体后移，向后翻页时出现重复或跳过；更稳的是用块索引或序号作为向旧方向的锚点 token。
- rubric 未覆盖的不足：`EndAuction` 与 `MarkUnsold` 共用 `lot-status` 锁，卖家结束可能撞上锁冲突（controller 用退避重试兜底）；`DrainBids` 是第二个消费 bids 的 Step，但与 `AcceptBids` 不会同时活跃，单写者保证仍成立。
- rubric 未覆盖的优点：卖家结束后立即把状态设为 Ended 并拒绝后续出价，语义清晰；controller 还演示了 `skip_timer` 测试 30 天超时、并发 200 次出价和 2,400 条保留验证。
- 若遵循 `dex-app-builder/SKILL.md` 的 Sequentially chunked AttributeMap 行（"a read only the requested page, never the whole map"）以及 `references/core/step.md`/`attribute.md`"exact instances for known keys, the whole map only to enumerate it"，第 9 项即可通过。

15/16
