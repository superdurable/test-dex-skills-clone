# d74cbd8a / C15-catalog-migration 评分说明

- 整体质量较高：`StartMigration` 用 `go_to_many` 同时启动 reader 和 writer；`ReadPage` 每次 Execute 读一页，cursor 放在 Step input；单一 writer 用 `for_one()` 按顺序消费；最后一页的通知带 `last=True`，writer 写完后 `graceful_complete` 并返回读写两个计数；两个计数 Attribute 各由一个分支写。controller 完整。
- 设计差异：Channel 只传小的 `PageReady` 通知，页内容放在 AttributeMap `page-bodies`，按 page index 存取，写完删除。这属于 rubric 认可的"消息只带页引用"方案，记录仍按导出顺序写入。结束标记用最后一页通知上的 end flag，没有单独的 sentinel，保证相同。
- 最严重的 Dex 规则问题：`WritePages` 用 `execute_load_attribute_maps=(PAGE_BODIES,)`（flow.py:81）在每次 Execute 加载整个 AttributeMap。writer 慢时 map 里可能积压上千页、每页 500 条，每写一页都要传输和解码全部积压页。skill `references/core/attribute.md` 的 Loading 规则写着"known key 只加载 exact instance，whole map 只用于枚举"。更简单的做法是把记录直接放进 Channel 消息（参考答案就是这样做的）。rubric 没覆盖这一点（capacity 明确不评分），所以没有扣分。
- 次要问题：`ReadPage` 的 `heartbeat_timeout`（3 min）小于 `execute_method_timeout`（5 min）。`references/python/primitives.md` 要求不发 heartbeat 的调用把 heartbeat_timeout 设成不小于 method timeout。业务上单页最多一分钟，所以 rubric 第 2 条仍然通过。`_RETRY` 只设了 `maximum_attempts=1000`，没有按 skill 的 time bounds 设 `total_duration`。
- 优点（rubric 未覆盖）：writer 每写一条就发 heartbeat，并用 `get_last_heartbeat_value` 在重试时从页内断点继续；writer Execute 显式设为 SYNC；页内容缺失时 `force_fail`，不会悄悄跳过记录。
- 缺点（rubric 未覆盖）：`records-written` 每 500 条才更新一次，馆员看到的写入进度比较粗；fake export 是 async（`asyncio.sleep`），可以取消，所以不需要 client timeout。
- 只要遵守 skill 的 AttributeMap 加载规则（exact instance load，或者不用 map、把记录直接放进 Channel），就能避免整 map 加载的问题。
- 9/9
