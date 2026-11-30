# 4db712fa C8-parking-revenue-sync 评分笔记

- 总体质量高：一个 Flow 对应一个 agreement，锚定式 6h Timer + `go_to_many(AwaitNextExport, SumMeterTakings)` 不漂移；预订 reference 为 `flow_id:number`；retry policy 3 次且 `total_duration` 显式覆盖三次 2h 尝试；`graceful_complete` 只在 booked+skipped == export_count 时触发。compile 与 visualize 均 pass，agent 自己跑过端到端验收（含慢预订重叠）。
- 最严重的 Dex 规则问题：无硬性违规。较小的偏离：`AwaitNextExport.wait_for` 用 `datetime.now` 和存储的 `next_due_at` 重新推算剩余时间（parking_flow.py:212），skill 建议用新的 `Timer(window)`，这样更简单、测试中 skip Timer 也更自然；rubric 明确接受锚定式，所以不扣分。
- 失败决策的认领没有用 `FAILURES` 的 exact instance lock，而是借用单例 `AGREEMENT.lock()` 作协调锁（RPC 与 `RecordExportFailure` 都声明了这个锁），保证等价；代价是与调度 Step、`SettleExport` 争用同一把锁，controller 有限次退避重试 `RpcLockConflictError` 来处理。
- run-now/skip-next 合并为一个 RPC + override Attribute + 按导出编号作 key 的 wake ChannelMap，残留消息不会影响下一次 wait，设计比两个无 key Channel 更稳。
- 决策 ChannelMap 以 `number-round` 作 key，杜绝了上一轮残留消息决定下一次失败；但 operator 需额外传 round 参数，略增使用负担。
- dexcli 的两个 `lock_requirement_not_declared` 警告经核对是良性的：所有并发写入者都声明了 `AGREEMENT.lock()`，`wait_for` 的无锁读取不受 override 写入影响。
- rubric 未覆盖的点：Worker 长时间停机后锚定式调度会连续追赶触发多个导出（是否符合业务未在 prompt 中定义）；`heartbeat_timeout` 设为 2h 但 Step 不发心跳，与 method timeout 重合，不影响行为。
- 可避免偏离的 skill 指引：dex-app-builder SKILL.md 中 "Deadlines that trigger work are durable Timers"（新 Timer 而非从存储时间戳推算），attribute.md "Whole-map coordination"/exact instance lock（为 map 用专用锁）。

rubric_passed/rubric_total: 12/12
