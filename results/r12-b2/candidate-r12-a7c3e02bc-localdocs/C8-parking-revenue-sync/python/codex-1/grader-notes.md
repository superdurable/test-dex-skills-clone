# 674f5681 / C8-parking-revenue-sync 评分笔记

- 总体质量高：一个 Flow 对应一个 agreement，anchored 调度（`due_at` 由 `flow_started_at` 起算）加 `go_to_many(ScheduleExport, BookExport)` 保证不漂移；Timer 与 override 的竞态（`has_timer_fired` 时删除多余消息）处理得很细；reference 由 Flow ID 和 export 编号组成，重试不变。
- 设计与参考答案不同，但按 Dex 规则成立：run-now 和 skip 合为一个 RPC 加一个 Channel，选择存在锁住的 `PROGRESS` 里；人工恢复不用 operator-wait Step，而是 `resolve_failure` 这个 transactional RPC 用 `next_steps` 重启 `BookExport`，或者记一次 skip。决定按 number+round 定位，在同一次 commit 里查到 `FAILURES` 的条目并删除，靠所有 writer 共用的 `PROGRESS` 锁串行化。
- 最严重的 Dex 规则问题：`ScheduleExport.execute` 持有 RPC 也要用的 `PROGRESS` 锁，却在锁内调用外部的 `sum_meter_takings`（parking_sync.py:182）。它只有 5s 方法超时、3 次重试，而且没有失败路由。真实的计价器数据源一慢或出错，整个 agreement 就会失败，期间 operator 的 RPC 也会一直遇到锁冲突。违反了 skills core/step.md:139「Under a lock that an RPC takes, make no external call」。
- 次要问题：`export-progress` 和 `failed-exports` 都没有声明 `writes_require_lock`，visualize 报了 2 个 `lock_requirement_not_declared` warning；用整体锁代替 exact instance 锁，并发度较低，但保证是对的。
- `wait_for` 用 `datetime.now()` 算剩余时间，属于 WaitFor 允许的只读操作，在 anchored 调度下是正确的。
- rubric 没覆盖到的问题（坏）：外部读取放在调度 Step 的锁内，而且没有失败路由；rubric 第 6 条只要求账本拒绝不能让整个 agreement 失败。rubric 没覆盖到的优点（好）：round 字段防止过期决定作用到同一 export 的下一次失败；controller 对 lock conflict 做了有上限的退避重试。
- 如果遵守 skills「锁内不做外部调用」，并且把汇总计价器数据的读取移到无锁的 `BookExport.execute`，或者单独放进一个有失败路由的 Step，就能避免上面的主要问题。
- 结果：12/12
