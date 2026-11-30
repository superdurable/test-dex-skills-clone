# c2e6cb5a / C3-auction-bids 评分笔记

- 整体：代码整洁，编译和 `dexcli visualize` 都通过；但没有采用 inbound event loop，而是用“RPC 持锁直接写入”的设计：`PlaceBid`/`EndAuction` 与 `AwaitInactivity` 的 Execute 共享 `lot-state` 锁，bid 在 RPC 里分配序号、写 `bids` map、删除过期条目。
- 最严重的 Dex 规则问题：`PlaceBid` 持 `STATE.lock()` 并对 `lot-state` 做读改写（src/flow.rs:173, 191-216），并发出价必然 `RpcLockConflict`，只靠 controller 无上限重试掩盖（controller.rs:100-120）。这正是 skill 里点名的反模式。
- 第二个失败：30 天不活跃用存储的 `idle_deadline_ms` 减墙钟算 Timer 时长（flow.rs:263-265），出价不唤醒 Step，unsold 由时钟比较决定（flow.rs:114-119, 275），而不是 `HasTimerFired` + 每次循环新建 Timer。
- 按评分原则 2 判为通过的替代机制：item 3/5 中同步写入 + 同一把锁保证了顺序、不丢失，结束前接受的出价已落盘；item 7 中每条 bid 一个 map instance（相当于 chunk size 1）。
- rubric 未覆盖的坏处：每条 bid 一个 instance，与 skill `attribute.md` “很小的记录要合成有界 chunk”的建议不符；Execute 也持锁，Step 运行期间所有出价都会冲突；controller 对锁冲突无限重试，没有上限。
- rubric 未覆盖的好处：RPC 带 request ID 可安全重试；金额用整数 cents；bidder 长度有上限；dropped cursor 返回空页。
- 本可避免失败的 skill 指引：`references/core/patterns/polling-and-timers.md` “Idle Timer with Resolution”（RPC 只校验并 publish 到 Channel，等待 Step 是唯一写入者，`goTo` 自身来重置 Timer，结束时 `forceCompleteIfChannelsEmpty`）；`SKILL.md:106` RPC 不等锁、冲突立即失败；`SKILL.md:172` Timer 只表达经过的秒数，Handler 只看 Timer 是否 fired。

14/16
