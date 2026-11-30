# b3e60a6a / C3-auction-bids 评分说明

- 总体：TypeScript 解答编译通过；job.json 里 `dexcli visualize` 结果为 `error`（visualizeFiles 为空），score.json 记为 fail。代码整洁，校验、分页、状态读取、Flow ID 去重都做得到位，但核心并发模型选错了。
- 最严重的 Dex 规则问题：`placeBid` RPC 用 `lockAttributes: [auctionLock]` 对 `auction-state` 做 read-modify-write，并由 RPC 自己写 `retained-bids`（`src/auction.ts:146-166`）。业务明确要求"有效出价不能因为别人同时出价而被拒"，这正是 SKILL Must "Concurrent read-modify-write callers that must not be refused publish instead of locking" 的场景；controller 用无上界的 `while (true)` 重试 `RpcLockConflictError`（`src/controller.ts:100-111`），只是把冲突藏起来，高并发下可能饿死。
- 第二个问题：30 天不活跃用存储的 `idleDeadlineMs - Date.now()` 算 Timer，并在 Execute 里用时钟比较 `endAt(state, Date.now())` 决定流拍，而不是 `hasTimerFired`；WaitFor 也不等出价 Channel（`src/auction.ts:108-125`）。
- 按替代机制判通过的项：5（出价与结束 RPC 共用同一锁，结束前提交的出价不会丢）、7/8（2,000 槽位的环形 AttributeMap，每次只写一个实例，覆盖即淘汰）。
- rubric 未覆盖的点：好的方面，RPC 支持 request ID 重放、`leader` 记录最高出价、状态读取在截止后即显示已结束；不好的方面，无界锁冲突重试、Execute 带 `executeLockAttributes` 时所有出价都会撞锁，以及 bidder 允许 8 KiB 使 2,000 条记录最多约 16 MB。
- 能避免失败的 skill 指引：`references/core/patterns/polling-and-timers.md` 的 "Idle Timer with Resolution"（RPC 只校验并 publish，单个等待 Step 用 `Wait.anyOf(bids.atLeast(1), endRequests.forOne(), Timer)` 消费、追加并 goTo 自身，结束 Step 用 `forceCompleteIfChannelsEmpty`）可同时避免第 2、3、6 项失败；`references/core/patterns/flow-shapes-and-state.md` 的 sequentially chunked AttributeMap 给出分块与保留的写法。

13/16
