# ce628e20 / C3-auction-bids 评分说明

- 整体质量：中上。`place_bid` 不加锁、只做校验和 publish，`RecordBids` 是唯一的消费者和写入者，按 Channel 顺序编号，每轮重新注册 30 天 Timer，用 `has_timer_fired` 判定流拍，并按 50 条一个 chunk 存进 AttributeMap 且删除 2,000 条以外的旧 chunk；controller 用 Client 读 Attribute 和指定的 map instance 分页。
- 最严重的 Dex 规则问题：结束拍卖没有走 Channel，也没有关闭 Step。`end_auction` 在 RPC 里直接写 `lot-status`，持有的 `STATUS` 锁和 `RecordBids.execute` 的锁是同一把（`auction/flow.py:132,200`），违反 Idle Timer with Resolution 里“RPC 不写等待 Step 读取或加锁的 Attribute”这条规则。run 也永远不会结束，`RecordBids` 一直循环（flow.py:141,168）。卖家的结束请求可能遇到锁冲突，controller 只重试 5 次（controller.py:96-102）。
- 第二个失败（item 7）：`execute_load_attribute_maps=(BID_CHUNKS,)` 每次追加都把整张 map（约 41 个 chunk）全部加载，没有用 `execute_load_attribute_map_instances` 只加载当前 chunk。原因是 retention 用了 `get_all_instance_keys` 扫描整张 map，没有用状态字段记录最旧的 chunk 再按 key 删除。
- 按 rubric 规定记录（不扣分）：bid 用的是 Channel，Channel 满（RESOURCE_EXHAUSTED）时 controller 只重试 8 次，之后会把一个有效 bid 拒掉（controller.py:81-91）。
- 按 rubric 规定记录（不扣分）：流拍关闭前先检查 `BIDS.size == 0`，没有用 ForceCompleteIfChannelsEmpty。但 run 一直不结束，所以竞态中到达的 bid 仍会被记录，只是 status 停在 unsold。
- rubric 没覆盖到的问题：`dexcli visualize` 失败，`RecordBids` 缺少 `dex:explanation` 和 `dex:group`；`lot-end-reason` 和 `lot-ended-at` 同时被 RPC 和 Step 写，visualize 报了 lock 警告（实际上两边都持有 `STATUS` 锁，已经串行）。Flow ID 直接用 lot_id，没有加前缀。
- rubric 没覆盖到的优点：bid 用 Decimal 严格校验；分页游标用 seq，新 bid 到来时也不会漂移；README 说明了 run 永不结束的理由（关闭的 run 有保留期），但 skill 给的做法是把要长期保留的数据放到 Attribute Store sync 或应用数据库。
- 怎样避免这两个失败：item 4 照 skill 的 Idle Timer with Resolution 做，`end_auction` 只往 `endRequests` Channel publish，由关闭 Step 用 ForceCompleteIfChannelsEmpty 结束 run。item 7 照 Sequentially chunked AttributeMap 和 SKILL.md:402 做（“Appends load only the current chunk”），固定使用 `current` instance，在状态 Attribute 里记录 `oldestRetainedToken`，按 key 删除旧 chunk。

14/16
