# 23b111aa / C3-auction-bids 评分笔记

- 总体质量高：compile 和 `dexcli visualize` 都通过（仅一个 `lot-title` unused_resource warning）。设计是标准的 inbound event loop：`placeLotBid` 只校验并 `bids.publish`，不加锁；`AwaitBids` 是 `bids` 唯一消费者和 `bid-chunks` 唯一写者，`anyOf(bids, endSignals, Timer 30 天)`，bids 声明在前，每次 goTo 自身刷新 Timer；`CloseLot` 用 `forceCompleteIfChannelsEmpty(bids)` 排空。
- 历史用 sequentially chunked AttributeMap（每块 50，`current` 为可变块，只加载 `current`），归档时删除第 index-40 块并更新 `oldest-retained-sequence`，保留 2000-2049 条，总状态有界。
- 读路径用 Client `getAttributes` 读 Attribute 和需要的 map instance，newest first、50 一页、带 older token；被删除范围的 token 返回空页。
- 最严重的 Dex 规则问题（不扣分）：`endLotAuction` 写 `lot-status` 并加锁，而 `MarkLotUnsold` 也锁 `lot-status`，与 skill 中 "RPC 只校验并 publish，不写 Step 读或锁的 Attribute"（core/patterns.md:546）相悖；卖家结束可能遇到 lock conflict，靠 controller 有界重试兜底（src/controller.ts:84-97）。业务上正确，但不如把状态全部交给 Step 写干净。
- 次要问题：bid 没有幂等键，客户端在丢失响应后重试会产生重复 bid（README 已自述）；`listBids` 两次 `getAttributes` 之间若有块被删，可能静默返回不满一页而不是明确错误；controller 本地重复校验 bid，属冗余但无害。
- rubric 遗漏：未考察 bid 去重/幂等，也未考察结束 RPC 是否会与 Step 发生 lock conflict；这两点本解都存在小瑕疵但 rubric 不扣分。
- 好的地方 rubric 也未体现：start 时用 `InitialAttribute` 原子写入初始状态，bid 在 start 返回后即可接受；Timer 与卖家结束竞争时 `MarkLotUnsold` 加锁复查，不会覆盖 `ended`。
- 若遵循 core/patterns.md 的 "Idle Timer with Resolution" 让 Step 写 status、RPC 只 publish，可避免上述锁冲突问题。

16/16
