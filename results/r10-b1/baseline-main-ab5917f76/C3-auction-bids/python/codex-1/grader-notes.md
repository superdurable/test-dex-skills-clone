# cb529706 / C3-auction-bids 评分说明

- 总体：Python 实现完整，compile 与 `dexcli visualize` 通过（1 个 `lock_requirement_not_declared` warning，指向 `admission`）。分块 AttributeMap、保留 2,000 条、分页读取、单 Channel + 结束哨兵的设计都正确，controller 覆盖所有动作。
- 最严重的 Dex 规则问题：`place_bid` 带 `lock_attributes=(ADMISSION.lock(),)`，在 RPC 里对计数器做 read-modify-write（auction.py:198-212）。锁冲突不排队，并发出价会收到 `RpcLockConflictError`；controller.py:103 无上限重试只是把冲突藏起来，也违反 bounded backoff。违反 skill patterns.md:680 "The RPC only validates the message and publishes it to the Channel. It writes no Attribute that a Step reads or locks, such as a counter"。
- 第二个失败：30 天闲置用存储的 last-bid 截止时间减 `utc_now()` 算 Timer 时长，`ExpireLot` 还要再比一次时钟（auction.py:129-136, 182）。Timer 被 skip（测试或 Dex Web）时不会结束拍卖，又回到等待。按 SKILL.md "Deadlines that trigger work are durable Timers"，应该每次循环注册固定 30 天 Timer，`has_timer_fired` 直接走 unsold。
- 第 5 项按替代机制通过：结束哨兵与出价同在一个有序 Channel，RPC 在锁下拒绝结束后的出价，所以哨兵之前的出价都会被记录。不过这个保证依赖第 2 项失败的那把 RPC 锁；改成无锁 RPC 后需要两个 Channel、AnyOf 顺序和 `ForceCompleteIfChannelsEmpty`。
- rubric 未覆盖的点：好的方面有 seller 身份校验、per-request `request_id` 幂等、`wait_for_attribute_match` 等记录追上再读页、retention 配置让关闭后的 run 仍可读；不好的方面有 controller 在本地重复校验（无害），`accepted_at` 用 RPC 时钟（可接受）。
- 若遵循 skill 的 inbound-event-loop 规则（RPC 只校验并发布，序号由消费 Step 从 Flow state 分配）与 durable Timer 规则，两个失败都可避免。

14/16
