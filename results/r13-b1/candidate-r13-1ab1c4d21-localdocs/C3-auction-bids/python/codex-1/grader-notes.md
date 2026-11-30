# 5dbe76de / C3-auction-bids 评分笔记

- 总体：代码整洁、可编译、visualize 通过（1 个 `lock_requirement_not_declared` warning）。验证、环形 AttributeMap 保留 2,000 条、newest-first 分页、状态读取和 controller 都做得扎实，但核心并发模型选错了。
- 最严重的 Dex 规则违反：`place_bid` 用 `lock_attributes=(AUCTION.lock(),)` 在 RPC 里对 `AUCTION` 做 read-modify-write 并直接写 `BIDS`（auction_flow.py:141-156），同一时刻的并发出价会得到 `RpcLockConflictError`，正好违反"有效出价不能因别人同时出价被拒"。`AwaitAuctionEnd` 的 `execute_lock_attributes` 还会在 Step 执行期间挡住所有出价。controller 用无上限的 `while True` 重试锁冲突（controller.py:72-88），只是掩盖，不是解决。
- 第二个问题：30 天计时用存储的 deadline 减 `utc_now()` 算 Timer 时长（auction_flow.py:113-118），unsold 由时钟比较决定（76、123），而不是"每次出价回到同一 Step、注册新 Timer、Timer 触发即 unsold"。
- rubric 没覆盖的：好的方面，环形 slot + `bid.sequence == sequence` 校验让分页在新出价覆盖旧 slot 时仍正确；README 说明了 closed-run retention。坏的方面，无上限锁冲突重试；RPC 和 status 用客户端时钟判断"已结束"，与 Flow 实际状态可能短暂不一致。
- 第 5、7、8 项按"不同机制但保证相同"判过：出价在 RPC 内同步提交，与 close 共用锁，因此不会丢；但这个机制本身就是第 2 项失败的原因。
- 能避免失败的 skill 指引：`references/core/patterns/polling-and-timers.md` 的 "Idle Timer with Resolution"（RPC 只校验并 publish 到 Channel、不加锁；唯一的等待 Step 消费并追加、loop back 重置 Timer；关闭 Step 用 `ForceCompleteIfChannelsEmpty` drain）以及 `references/python/patterns.md` 中 Inbound event loop 一行；SKILL.md Timers 一节（Timer 只表达经过的秒数，handler 只看是否触发）。
- 13/16
