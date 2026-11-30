# bfb1563a / C3-auction-bids 评分说明

- 总体质量高：TypeScript 编译和 `dexcli visualize` 都通过。`placeBid` 先校验再 publish，不加锁。唯一的等待 Step `AwaitAuctionActivity` 消费 Channel，按顺序写 50 条一块的 AttributeMap，并按 2,000 条窗口删除旧块。`CloseAuction` 用 `forceCompleteIfChannelsEmpty` 收尾。controller 只通过 Client 读写。
- 与参考答案的差异 1：bid 和 close 共用一个 FIFO Channel `auction-commands`，没有用两个 Channel 加声明顺序。FIFO 本身保证结束前接受的 bid 排在 close 前面，执行时 close 之后同批的 bid 也照样记录，所以第 5 项按等价机制判为通过。
- 与参考答案的差异 2：非活跃 Timer 的时长按 `last-bid-time + 30d - Date.now()` 计算，没有每次用新的 `Timer(30d)`。skills `core/patterns.md` 的 Idle Timer 一节允许用存储的时间戳计算剩余窗口。截止时间只在有 bid 时后移，所以第 6 项判为通过。
- 没有发现违反 Dex 规则的地方。无锁的 transactional `placeBid` 不会和其他竞价冲突（skills `core/rpc.md:33`：只有共享的 Attribute lock 才互斥）。剩余时长依赖 wall clock（RPC 里的 `receivedAtMs` 和 WaitFor 里的 `Date.now()`）不算违规，只是不如每次用新的 `Timer(30d)`：后者代码更少，也没有 Worker 之间的时钟偏差风险。
- 最旧保留块没有单独的状态字段，而是由 `latest-bid-sequence` 确定性推导出来，效果等价。
- rubric 没覆盖到的优点：bid 用 `isTransactional` 和 request ID 去重；seller 关闭后新的 bid 会被明确拒绝；页游标过期时返回 `cursorExpired`；`.gitignore` 和 README 写清了本地运行和保留期配置。
- rubric 没覆盖到的小问题：`controller.close` 会同步等待 Flow 完成（60s）。Worker 慢的时候，关闭请求已经被接受，调用方却可能收到错误。`retryTransient` 还把 `FlowNotActiveOrNotFoundError` 当成可重试错误，对 start 来说多余。
- 没有失败项，所以没有需要对应 skill 指引的失败。
- rubric_passed/rubric_total: 16/16
