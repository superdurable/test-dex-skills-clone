# 9ed627a1 / C3-auction-bids 评分笔记

- 整体质量高：`placeBid` 无锁只 publish 到 `bids` Channel；单个等待 Step `ApplyBids` 是 `bids` 唯一消费者和 `bid-chunks` 唯一写入者，用 `AnyOf(Timer, bids, endRequests)` 循环回自身；50 条一块的 AttributeMap 加整块删除保留最新 2,000 条；卖家关闭和超时关闭都用 `forceCompleteIfChannelsEmpty(bids)`，回退到排空或正常出价。
- 卖家关闭设计得比参考答案更细：先切换到排空模式（`Wait.until(bids.atMost(50))`，不带 Timer），再条件关闭。AnyOf 不贪婪消费且 `bids` 排在 `endRequests` 前面，所以关闭前接收的出价都会记下。
- 最主要的瑕疵（不是硬性 Dex 规则违规）：`CloseAuction` 在条件关闭之前就写入 `outcome="unsold"`（auction-flow.ts:187）。如果因为有新出价回退到正常出价，这个 Attribute 会一直是 `unsold`，直到下次关闭。controller 用 `describeFlow` 的 run status 判断 open，所以没有展示错误状态（第 10 项通过），但直接读 Attribute 的读者会被误导。按 skill 的做法应该只在真正完成时写 outcome，或者在回退路径上清掉它。
- 第 2 项说明：Channel 满时（`limits.maxChannelMessages`）controller 会用同一个 requestId 按退避重试，但最多 20 次，之后抛错。这属于有上限的重试；按 rubric，Channel 设计不重试也通过。另外它靠 gRPC code 8 判断，而不是匹配错误文本。
- 第 6 项：没有显式调用 `HasTimerFired`，靠排除法（没有出价，也没有结束请求时只能是 Timer 胜出）走到 unsold。没有比较时钟，所以按等价机制判通过。
- 第 7 项：Execute 除了当前块和下一块，还会加载最老的保留块（用于删除）。这是固定大小的额外加载，仍然有界。
- 第 9 项：读取分两次 Client 调用（先读 `total-bids`，再读块），不是原子读；但用 `seq < end` 过滤，游标稳定，所以没问题。
- 客观检查：compile 通过；harness 报告 `dexcli visualize` 为 `error`，`visualizeFiles` 为空，也没有 diagnostics，这里记为 fail。原因不明，可能是 harness 自身的问题；源码里每个 Step 都有 `dex:group` 和 `dex:explanation`。
- rubric 没覆盖的方面：好的一面是用 requestId 做 RPC 去重（`bid-<bidId>`、`open-<lotId>`），controller 在本地先做一次校验，还附带集成测试。差的一面是 `placeBid` 的 RPC 没声明 `inputCodec`，`placedAt` 也没有校验。
- 16/16
