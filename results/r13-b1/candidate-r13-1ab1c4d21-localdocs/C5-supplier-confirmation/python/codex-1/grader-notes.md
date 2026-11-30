# 0514c216 / C5-supplier-confirmation 评分说明

- 整体质量较高：compile 与 `dexcli visualize` 都通过。visualize 有 2 个 `lock_requirement_not_declared` warning：已安装的 SDK 1.45.17 没有 `writes_require_lock`，锁本身已在 RPC 和 Execute 上用同一个 `DECISION.lock()` 声明。fulfilment 只在 confirmed 分支的 Execute 中调用一次，services log 里没有重复的 key。结果在完成输出、`DECISION` Attribute 和 SQLite 外部存档中都能读到。
- 设计是 rubric item 1 的变体：confirm 和 buyer cancel 在锁内直接记录结果，并 publish 一个空负载的 `decision-changed`；note 存在 Attribute 里。decline 只写 `pending-decline`，再由 `SettleDecline` 等待同一个 100 ms 时钟区间里到达的 confirmation。这既不完全是 (a) 也不完全是 (b)，但 confirmation 优先级不会丢，所以判 pass。
- 最值得注意的 Dex 规则问题（未扣分）：“同一时刻”取的是 Worker 本地 `time_ns()` 的 100 ms 分桶。RPC 和 `SettleDecline.wait_for`（L143）都读这个时钟，多个 Worker 之间的时钟偏差会让分桶边界不一致。不过 WaitFor 读时钟只决定是 skip 还是等待 1 秒，结果仍由加锁的 Execute 决定，所以没有效果丢失或重复。
- 时钟记录（item 12，只记录不扣分）：48h Timer 的时长是 `flow_started_at + 48h - datetime.now()`（L111）。它锚定在 Dex 时间戳上，只有 Worker 与 Server 时钟同步时才与业务截止时间等价；Worker 时钟偏快会让 cancel 提前触发。直接用 `Timer.by_duration(48h)` 更简单，也不受时钟偏差影响。
- rubric 未覆盖的优点：fulfilment 把 4xx 区分为不可重试并记录错误，重试预算 4h，另有 failure route。controller 遇到 RPC 锁冲突时做有限次退避重试，request_id 支持幂等重试。README 如实写明服务契约没有去重，回执丢失时有风险。
- rubric 未覆盖的不足：所有动作共用一个 Channel，负载为空，业务信息全放在 Attribute 里，可读性不如 reference 按动作拆分的 Channel。`SettleDecline` 多出一个宽限等待 Step，流程比必要的更复杂。
- 对应的 skill 指引：dex-app-builder SKILL.md 的 “Close a reply window” 模式让所有 deciding RPC 和 Execute 共用一个锁、关闭同一个窗口，可以直接得到 first-commit 语义，不需要 100 ms 分桶和宽限 Step。Timers 一节说明 Timer 时长从 WaitFor 提交时刻起算，不需要用时钟去算剩余时长。
- 13/13
