# C3-auction-bids / df8e2e5a 评分说明

- 总体：设计整体正确、简洁。`placeBid` 校验后无锁 publish 到 `bids`；`CollectBids` 是唯一的消费者和写入者，用 `AnyOf(bids, endRequests, Timer 30 天)` 循环；`FinishLot` 用 `forceCompleteIfChannelsEmpty` 处理结束后还没记录的 bid；Controller 全部通过 Client 调用。
- 客观检查：job.json 里 visualize 是 `error`，`visualizeFiles` 为空，属于结果缺失。原因是 workspace 没有 `node_modules`，而且依赖写的是 `typescript ^7.0.2`。我把源码复制到 scratchpad，用 typescript 5.9.3 重跑 `dexcli visualize` v1.48.0（`--typescript-compiler`），结果 valid、没有诊断，记为 pass。
- 最严重的 Dex 规则问题（item 7）：`CollectBids` 的 `executeLoadAttributeMaps: [bidChunks]` 每次执行都加载整个 map（约 41 块、约 2,050 条 bid），还用 `getAllInstanceKeys` 枚举 key 来做保留删除。skills 的 Sequentially chunked AttributeMap 模式明确说 "Appends load only the current chunk"，`core/step.md` 说 "Select exact instances when the keys are known. Select the whole map only to enumerate it"。改成从 `bidCount` 算出当前块和要删除的块的 key、只加载这几个 instance，就能避免。
- item 9 失败：分页用的是从实时 `bidCount` 往回数的页号，不是指向下一页较旧数据的稳定 token。翻页过程中有新 bid 进来，所有页都会整体移动，读者会看到重复的 bid。按模式里的 `getPage(token)`，用块 key 做 token 就能避免。读取时只读需要的 1 到 2 个块，被删掉的块读出来是空页，这两点是对的。
- item 8 按替代机制判 pass：没有单独存 `oldestKeptChunk`，而是从 `bidCount` 推出最旧的保留块，上限一样。
- rubric 没覆盖到的问题：idle timer 触发后，`FinishLot` 写入 unsold 的同时，可能并发收到一个 bid。这个 bid 会返回 accepted，`forceCompleteIfChannelsEmpty` 的回退也会把它记录下来，但 lot 最后仍然以 unsold 结束，和 "每个新 bid 重新开始计 30 天" 有一点冲突（毫秒级竞态）。另外 `executeRetry.maximumAttempts: 1000` 没有给出理由。Controller 在 `placeBid` 上对 `RpcLockConflictError` 做重试是多余的，因为这个 RPC 不加锁。
- rubric 没覆盖到的好的地方：ended 之后 `placeBid` 会直接拒绝并给出原因；`endAuction` 是幂等的，重复调用返回已有的结果。
- 14/16
