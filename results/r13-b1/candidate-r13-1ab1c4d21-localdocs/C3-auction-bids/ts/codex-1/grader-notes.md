# 091a68be / C3-auction-bids 评分笔记

- 整体：TypeScript 解答能编译，结构清楚（`LotAuction` 一个 Step `AwaitAuctionEnd`、两个 RPC、controller 用 Client 读写），校验、结束说明、分页读取、状态读取和有界存储都做得对；但核心并发模型没有用 inbound event loop。
- 最严重的 Dex 规则违反：`placeBid` RPC 带 `lockAttributes: [auctionState.lock()]` 并在 RPC 里读改写 `auctionState` 和 `bid-slots`（`src/auction.ts:158-178, 203`），同时 `AwaitAuctionEnd` 也用同一把锁执行。多个出价者同时出价会得到 `RpcLockConflictError`，只能靠 controller 无限退避重试（`src/controller.ts:150-158`）掩盖，违背"有效出价不能因并发被拒"。
- 第二个问题：30 天无出价靠存储的 `idleDeadlineMs` 与 `Date.now()` 比较来决定（`endingAt`，`src/auction.ts:96-100, 122-133`），WaitFor 用剩余时间算 Timer，Execute 从不调用 `hasTimerFired`；controller 读状态时也用本地时钟判定"已结束"（`src/controller.ts:132`）。
- 采用的替代机制（按评分规则 2 判为通过）：同一把锁串行化，保证已接受出价有序、不丢，且 close 之前接受的出价都已提交（第 3、5 项）；每个出价一个 map instance、按 `(sequence-1) % 2000` 环形覆盖，等价于分块 + 删除旧块（第 7、8 项）。
- rubric 没覆盖的优点：controller 为每次写入提供 operation ID 并用作 requestId，重试幂等；被丢弃区间的游标返回空页；README 说明了 request ID 保留窗口和关闭后的保留期。
- rubric 没覆盖的缺点：没有 bid Channel，出价请求无法在 Step 执行期间排队；`highestBid` 和 `winner` 由 RPC 计算，属于可接受替代；`startFlow` 用固定 requestId `"start-lot"`，影响不大。
- 客观检查：compile 通过；harness 的 visualize 结果为 error，复查原因为工作区缺少 `typescript` 包（`typescript_analyzer_failed`，环境问题），agent 自己的 `.local/render.log` 显示 `valid: true`，因此记为 skipped。
- 若遵循 skill 可避免的失败：`references/core/patterns/polling-and-timers.md` 的 "Idle Timer with Resolution" 规定 RPC 只校验并 publish 到 Channel、不加锁，唯一等待 Step 是唯一写者并 `goTo` 自身以重置 Timer，在 Execute 中用 `hasTimerFired` 判断胜者（可避免第 2、6 项失败）；`references/typescript/patterns.md` 的 inbound event loop 行给出了 `Wait.anyOf(replies.atLeast(1), resolutions.forOne(), Timer.byDuration(...))` 和 `forceCompleteIfChannelsEmpty` 骨架；`channels-and-updates.md:56` 明确 RPC 不写 Step 会读或锁的 Attribute。

rubric_passed/rubric_total: 14/16
