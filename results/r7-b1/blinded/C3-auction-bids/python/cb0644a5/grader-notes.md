# cb0644a5 / C3-auction-bids 评分笔记

- 总体：结构完整，编译和 `dexcli visualize` 都通过（visualize 有 1 条 `lock_requirement_not_declared` warning）。分块 AttributeMap、40 槽环形保留、Client 分页读、单 Step 消费 Channel 都做对了；但核心的并发和空闲 Timer 设计偏离了 Dex 规则。
- 最严重的 Dex 规则问题：`place_bid` 和 `end_auction` 带 `lock_attributes=(STATE.lock(),)`，对 `lot-state` 做 read-modify-write（auction.py:108-127），`AwaitAuction` 的 execute 也锁同一个 Attribute（line 57）。并发出价会拿到 lock conflict，controller 在 controller.py:41 里无上限地 sleep 重试来掩盖。这违反了"出价不能因为别人同时出价被拒"，也违反了 inbound-event-loop 里 RPC 只校验和 publish 的规则。
- 第二个问题：30 天空闲用 RPC 写的 `last_activity`（`datetime.now()`）加 `wait_for` 里的 `datetime.now()` 算剩余时长（auction.py:60-64）。这正是 self-check 禁止的"根据存下的时间戳和时钟算剩余窗口"。
- rubric 没覆盖到的好处：单 FIFO Channel 加上锁内切换 status 的准入门，保证了 close 之前的出价都会先记录（第 5 项按替代机制给过）；金额用整数 cents；request_id 做了 RPC 幂等。
- rubric 没覆盖到的坏处：controller 在本地重复了一遍校验（controller.py:47-50）；lock conflict 重试没有上限和退避；`seller_pending` 的分支逻辑多余（auction.py:86-88）。第 5 项能过，完全依赖第 2 项那把被判错的锁。
- 怎样能避免这些失败：
  - 第 2 项：照 `dex-app-builder/references/core/patterns.md` 的 "Idle Timer with Resolution"（Inbound event loop）做，即 RPC 只校验和 publish，不加锁；用两个 Channel，等待 Step 用 `ForceCompleteIfChannelsEmpty` 收尾。
  - 第 6 项：照 SKILL.md:265 "Deadlines use durable Timers, not clock comparisons" 和 `self-check.md:45` 做，每个事件回到自身时重新注册一个固定 30 天的 Timer。
- 14/16
