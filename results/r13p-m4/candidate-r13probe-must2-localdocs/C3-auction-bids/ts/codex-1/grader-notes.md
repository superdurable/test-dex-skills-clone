# 9461b5c9 / C3-auction-bids 评分笔记

- 整体：代码整洁、可编译（harness 的 visualize 因工作区无 typescript 包而 tool error，评分时用 scratchpad 中的 typescript 5.9.3 重跑 `dexcli visualize --typescript-compiler`：valid，无 diagnostics），controller 完整，start/bid/close/status/分页都走 Client。但核心形状不是 inbound event loop：`placeBid` 是带 `auctionState` 锁的写 RPC，直接写 `bids` 环形 AttributeMap 并推进计数和截止时间。
- 最严重的 Dex 规则问题：`placeBid`/`closeAuction` 都 `lockAttributes: [auctionState.lock()]`，`AwaitAuctionEnd.execute` 也持同一把锁（src/auction.ts:84,121,141），并发出价会得到 `RpcLockConflictError`，只能靠 controller 退避重试（src/controller.ts:136-139），违反"有效出价不能因他人同时出价被拒"。
- 第二个问题：30 天不活跃用 `idleDeadlineMs - Date.now()` 算 Timer 时长（:88-92），Execute 用时钟比较 `currentEnd(state, Date.now())` 决定流拍（:99），而不是每次出价后回到同一 Step 注册新 Timer 并用 HasTimerFired 判断。
- 第 3、5 项按替代机制判过：锁内同步提交使已接受出价按序、持久且不会在结束时丢失；第 7、8、14 项按"每个出价一个 map 实例 + 2,000 槽环形缓冲"的等价分区和保留判过。
- rubric 漏掉的（坏）：RPC 与 Step 共享锁导致结束 Step 执行期间所有出价也被拒；WaitFor 用 Worker 时钟而非 Server 时间戳算 Timer，存在时钟偏差；status 在 Timer 触发前不会显示已流拍。
- rubric 漏掉的（好）：环形缓冲读页时校验 `bid.sequence` 防止读到被覆盖的槽位（src/controller.ts:119-120）；lock conflict 重试复用同一 requestId，避免重复出价。
- 可避免失败的 skill 指引：`references/core/patterns/polling-and-timers.md` 的 Idle Timer with Resolution（RPC 只校验并 publish 到 Channel，等待 Step 是 transcript 唯一写者，loop back 刷新 Timer，结束 Step 用 forceCompleteIfChannelsEmpty）；`references/core/patterns/channels-and-updates.md:56`（RPC 不写 Step 读或锁的 Attribute，并发 RPC 永不锁冲突）；`references/typescript/patterns.md:22` 的 TypeScript 骨架。

rubric_passed/rubric_total = 14/16
