# f6afa02f / C5-supplier-confirmation 评分笔记

- 总体质量较高：一个等待 Step 用 AnyOf 竞争 confirm/decline/cancel 三个 Channel 与 48h Timer，RPC 与加锁的 Execute 共享 `SUBMISSIONS` 锁，outcome 只记录一次，fulfilment 在独立 Step 中以 `order_id` 调用，controller 完整（start、三个 RPC、等待 Step 完成后读 Attribute、关闭错误转为读取）。compile 与 visualize 均通过。
- 最严重的 Dex 规则问题（第 4 条）：用 Worker 本地 `datetime.now()` 记录的 `admitted_at` 给候选排序，优先级只在时间戳完全相等时才起作用；窗口首答后不关闭，异类回答照样 admit 并 publish。这样既不是 (a) 提交顺序（多 Worker 时钟偏差或 NTP 回拨会让后提交的 decline 胜出），也不是 (b) 同时就绪时 confirm 优先（decline 早几毫秒入队就会胜）。README 的 "Workers use synchronized UTC clocks" 是 Dex 不提供的前提。
- 按 skills `patterns.md` 的 "Close a reply window with an Attribute lock"（首答即关窗，后续得到 window closed）或 "Arbitrate by business priority" 的 locked round（按 rank 排序、admission order 只用于打破平局，且用锁内序号而非时钟）即可避免。
- 第 2 条判 pass 的理由：超时分支只在没有 submission 时可达，而守卫在 `not has_timer_fired()` 且无 submission 时 raise，所以 Timer 由 `has_timer_fired()` 确认，没有从未设 outcome 推断。
- 时钟记录（不扣分）：WaitFor 的 Timer 时长按 `flow_started_at + 48h - now` 计算，锚点是 Dex 时间戳，`ceil` 至多晚 1s，result-equivalent；RPC 中用时钟对比存储截止拒绝迟到请求，skills 允许。
- rubric 未覆盖的不足：加锁 Execute 有短重试预算但没有 failure route，重试耗尽时 Flow 直接失败；Channel payload 为 `None`，note 只存在 Attribute；RPC 返回 `None`，调用方需靠 controller 再读一次才知道是否被采纳。
- rubric 未覆盖的优点：start 带确定性 `request_id` 与 `IdReusePolicy.DISALLOW`；RPC 锁冲突有有界退避重试；配置了保留期以便关闭后仍能读结果。
- 12/13
