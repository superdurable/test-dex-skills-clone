# af943c53 / C3-auction-bids 评分笔记

- 总体：质量较高。采用"锁定 RPC 直接写入"设计：`place_bid`、`end_auction` 和 Step 的 Execute 共用 `ADMISSION_LOCK`，每个 bid 在 RPC 提交时即写入 2,000 槽的 AttributeMap ring；controller 对 `RpcLockConflictError` 无上限重试并复用 request_id，既不拒绝有效 bid 也不重复写入。compile 和 `dexcli visualize` 都通过。
- 最严重的 Dex 规则问题（item 6）：30 天无人出价没有用 Idle Timer 模式。`AwaitAuctionEnd.wait_for` 只等 `SELLER_CLOSED` 和一个用 `idle_deadline - datetime.now()` 算出时长的 Timer，bid 不会唤醒 Step；是否 unsold 由 `closure_at` 的时钟比较决定，而不是 `HasTimerFired`（`lot_auction/process.py:112-138`）。rubric 把这种情况明确列为 fail。
- 公平地说，这个设计在业务上大体成立：它是 skills 里 "hard cutoff" 的写法（截止时间存在 Attribute 里，admission 时用时钟比较），status 和 bid 拒绝保持一致。但它依赖 Worker 时钟：不同 Worker 的时钟偏差会影响截止判断，WaitFor 每次重试算出的时长也不同。
- 能避免这个失败的 skill 指引：SKILL.md 设计表中的 "Idle Timer"：一个 Step 用 AnyOf 等活动 Channel、结束 Channel 和 idle Timer，记录活动后回到自己重新注册 Timer，Timer 触发后再处理。
- rubric 没覆盖的优点：读取分页时校验槽位里的 sequence，能发现 ring 回绕；`get_status` 是只读 RPC，run 结束后仍可读；seller close 在锁内同时写入 closure 并 publish Channel，关闭和 admission 严格串行化。
- rubric 没覆盖的缺点：每个 bid 单独占一个 map instance（skills 建议很小的记录按 chunk 分组以减少每个 instance 的开销），但总数固定在 2,000，所以 item 7 按"等价分区布局"判通过；`get_status` 和 `place_bid` 在 run 关闭前就按时钟报告 ended，会和 run 状态短暂不一致。
- Channel 满的情况不适用（bid 不经过 Channel）。
- 15/16
