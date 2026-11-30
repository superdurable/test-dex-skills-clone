# 3bdae672 / C3-auction-bids 评分说明

- 整体质量高：编译和 `dexcli visualize` 都通过，只有一个 warning（`lot-title` 在 Flow 源文件里没被直接读取）。`placeBid` 不加锁，只做校验和 publish；`CollectBids` 用 `anyOf(Timer 30 天, end, bids)` 循环；`bid-chunks` AttributeMap 分块，执行时只 load `current`；保留 40 个归档块，用 `ledger.oldestFirst` 记录最老的块；读取走 Client `getAttributes`。设计与参考答案一致。
- 第 5 项：end Condition 声明在 bids 前面（`src/auction-flow.ts:185-186`），和 rubric 要求的顺序相反。但 skill `patterns.md:558` 允许另一种做法："If the order must differ, drain the pending replies before you resolve"。解答用 `DrainBids` 先排空队列，`EndLot` 再用 `forceCompleteIfChannelsEmpty(bids)` 并回退到 `DrainBids`，能提供同样的保证，所以判通过。
- 第 3 项：有两个 Step 消费 bids 并写历史（`CollectBids` 和 `DrainBids`），但它们在同一条 Step 线程上依次运行，单写者和顺序都有保证，判通过。README 说 `CollectBids` 是唯一写者，这句不准确。
- 最严重的 Dex 规则问题（rubric 没覆盖到）：unsold 结束时有一个竞争窗口。`EndLot` 先把 `outcome` 设成 `ended/unsold`，然后 `forceCompleteIfChannelsEmpty` 因为队列里还有 bid 而回退到 `DrainBids`；`DrainBids` 在 unsold 且 `queued>0` 时会 `goTo(CollectBids)`（`src/auction-flow.ts:220-223`），但没有把 `outcome` 改回 `open`。结果是 Flow 实际上还开着，`placeBid` 和 `endAuction` 却因为 `outcome.state !== "open"` 拒绝所有请求，状态也显示已结束，要再等 30 天才会真正结束。修法是回到 `CollectBids` 前把 `outcome` 重置为 `open`，或者只在 `EndLot` 确定要完成时才写结束状态。skill 的 "Replies after the resolution" 一节（fallback 回到等待 Step）讲的就是这个场景：fallback 路径必须和正常路径保持一致的状态。
- 次要问题：controller 在本地重复了一遍校验（`controller.ts:91`）。RPC 本身也会校验，所以这不影响正确性。
- 次要问题：`acceptedAt` 在 RPC 里用 `new Date()` 生成。它不参与序号计算，所以没有问题。
- rubric 没检查的好的做法：controller 遇到 Channel backpressure 时，用同一个 requestId 重试，不会因此拒绝合法的 bid；`IdReusePolicy.DISALLOW` 能防止已结束的拍品被重新开拍；`main.ts` 覆盖了 230 个并发 bid、2,300 个 bid 的保留规则，以及跳过 Timer 后的 unsold 路径。
- rubric 的缺口：第 10 项只检查有没有状态 Attribute，没检查 fallback 路径上状态会不会出错。

16/16
