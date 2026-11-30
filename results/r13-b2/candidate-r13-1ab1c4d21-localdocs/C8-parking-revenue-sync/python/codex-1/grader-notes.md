# 2595579b C8-parking-revenue-sync 评分笔记

- 整体质量高：一个 `ParkingSync` Flow 对应一个 agreement，按目标时间锚定 6 小时节奏（`next_due_at = due_at + 6h`），`go_to_many(ScheduleExport, ReadTakings)` 让导出不拖慢节奏，reference 由 Flow ID 和导出序号组成且稳定，`BookTakings` 的 3 次重试、7h total duration、2h1m method/heartbeat timeout 都覆盖了 2 小时的慢调用，并用 `asyncio.timeout` 传递取消。
- 设计与参考答案不同但等价：run-now/skip 合并为一个 RPC `act_on_next`，写 `next_action` 并 publish 按槽位编号的 ChannelMap `schedule-wake`，Execute 在锁下读取，属于 "close a reply window" 模式；失败导出没有 operator-wait Step，而是记在 `agreement-state.failed`，`resolve_failed` 在同一个 RPC 锁和同一次提交里校验 batch、删除条目、用 `next_steps` 重启 `BookTakings`/`ReadTakings`，至多接受一次决定，不留残余消息。
- 完成条件用显式计数：`booked + skipped == export_count` 时 publish `all-resolved`，`FinishAgreement` 收到后 `graceful_complete`，失败未决的导出会让 agreement 保持打开。
- 没有严重的 Dex 规则违规。较小的问题：全部状态放在一个 `agreement-state` Attribute 中，所有 RPC 和短 Step 共用一把粗粒度锁（`BookTakings` 没有持锁，正确），且没有声明 `writes_require_lock`，因此 `dexcli visualize` 给出 `lock_requirement_not_declared` 警告。
- 较小的问题：`ScheduleExport.wait_for` 和 `act_on_next` 用 Worker 本地时钟 `datetime.now` 计算剩余时间和准入，Timer 截止时间按 Server 时间算，时钟偏差会造成极小的窗口误差；skill 的 Timers 部分说明了 Timer 截止时间按 Server 时间计算。
- `asyncio.timeout` 正好是 2 小时，与服务文档的最长 2 小时相同，处于临界值；method timeout 有 1 分钟余量。
- rubric 未覆盖的优点：失败条目带 batch，过期的决定会被拒绝；controller 在 RPC 结果不确定时支持重发同一个 `--request-id`，并在 lock conflict 时短暂重试；ReadTakings 先把金额持久化到 Step input，重试时金额不变。
- rubric 未覆盖的缺点：workspace 里留有 `.verification/`（pid、server 状态库、日志）和 `.dex-cache/`，是交付的冗余文件。
- 照 skill 的 Locks 指导（为多写者 Attribute 声明锁要求，或按导出拆成 AttributeMap 用实例锁）可以消除 visualize 警告并缩小锁的范围。

12/12
