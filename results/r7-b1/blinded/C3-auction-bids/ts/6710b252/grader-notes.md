# 6710b252 / C3-auction-bids 评分笔记

- 整体质量较高：bid RPC 无锁只 publish，AwaitBids 是 bids Channel 唯一 consumer 和 bid-chunks 唯一 writer，AttributeMap 按 50 条分块、按 2000 条保留删除旧块，30 天 Timer 每轮重新注册，controller 全部走 Client（startFlow + ignoreAlreadyStarted、invokeRPCWithOptions 带稳定 requestId、getAttributes 读 Attribute 和 map instance）。compile 与 visualize 均 pass。
- 最严重的 Dex 规则问题（item 5）：`Wait.anyOf` 中 `endRequests.forOne` 声明在 `bids.range` 之前（src/auction-flow.ts:180-181），两者同时就绪时 end 先赢。作者用 EndLot 的 `forceCompleteIfChannelsEmpty` 回到 AwaitBids(pendingEnd) 来 drain，但该模式下 waitFor 只等 bids（:176），记录后又回到自身（:232），永远不回 EndLot；而 placeBid 在 endRequested 后拒绝新 bid，所以 run 永久挂起在 AwaitBids，不会 complete。状态 Attribute 虽显示 ended，但 Flow 实际一直开着。
- 测试 "seller ends the auction" 只轮询 status=ended，没有覆盖 bid 与 end 同时排队的竞争，也没检查 run 是否 completed，因此没发现挂起。
- 次要问题：AwaitBids 每次执行都 load oldest..oldest+4 共 5 个满块（约 250 条 bid）只为删除，数据传输偏大但有界；placeBid 读 endRequested 不加锁属于 snapshot 读，晚到的 bid 仍会被 EndLot 的 drain 接住（但会触发上面的挂起路径）。
- rubric 未覆盖的优点：controller 对 Channel 满（RESOURCE_EXHAUSTED）用同一 requestId 退避重试，不把有效 bid 当作拒绝；unsold 结束时若有 bid 竞争会重新打开 lot。
- rubric 未覆盖的缺点：drain 路径的 liveness（run 能否最终结束）只在 item 5 中间接体现；status 在 drain 完成前就写成 ended，读者可能在 bidsRecorded 还没到位时看到 ended。
- 可避免失败的 skill 指引：dex-app-builder/references/core/patterns.md:475 "Declare the reply Channel before the resolution Channel in AnyOf ... If the order must differ, drain the pending replies before you resolve"；:479 fallback 回到 waiting Step 后 "records the remaining replies and moves to Resolve again"——本解答漏了 "moves to Resolve again" 这一步。
- 15/16
