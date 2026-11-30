# C8 grader notes (b45f318a)

- 总体：质量高。一个 Flow 管一个 agreement；锚定式 cutoff（start + 6h，覆盖后从 admitted_at 重新计时），`go_to_many(BookExport, ScheduleExport(n+1))` 保证慢导出不漂移；ledger reference 为 `flow_id:n`，跨重试和人工重试不变；`RetryPolicy(3, total_duration=8h)` + ExecuteFailure 路由记录失败原因；`graceful_complete` 只在 booked+skipped == count 时触发，未决失败会让 run 保持打开。
- 与参考实现不同但等价的机制：run-now/skip-next 合并为一个 RPC + 按导出号分键的 ChannelMap（动作存在 SCHEDULE Attribute，并与 ScheduleExport 的 Execute 共用同一个 lock）；失败分支没有等待 Step，而是 `dead_end`，由决策 RPC 用 `next_steps` 直接把 Flow 推回 BookExport 或 CountResolvedExport（skill step.md:85 确认没有 active Step 的 Flow 会保持打开、可以被 RPC 推进）。另外加了失败轮次 round，防止过期决策作用到下一次失败。
- 最严重的 Dex 规则问题（不影响得分）：`failed-exports` 的写入方没有共用同一个 lock。`RecordFailedExport` 不加锁写入，决策 RPC 用的是单例 TOTALS lock 而不是精确实例 lock（dexcli 报 `lock_requirement_not_declared`）。按因果顺序，同一个 key 不会被并发写，而且有 round 校验，所以不会产生实际竞态；但这偏离了 skill attribute.md:57 和 rpc.md:52 要求的“写同一个受保护 map 的每个方法都声明同一个 lock / 实例 lock + load”。
- 小问题：`execute_method_timeout` 和 `heartbeat_timeout` 都正好是 2h，等于业务上限，刚好 2 小时的导出可能被判超时，最好留一些余量（参考实现用 2.5h）。`schedule` Attribute 在 WaitFor 里不加锁读取，dexcli 有 warning，实际无害。
- rubric 没覆盖到的点：好的方面有锚定式调度在停机恢复后会补上逾期的 slot、覆盖操作带预期导出号防止误伤后一个导出、start 的 request_id 由输入哈希得到；不足的方面是 rubric 没有检查方法超时相对 2 小时上限的余量。
- 没有失败项，所以不需要追溯 skill 指引。若要消除 warning，遵循 rpc.md 的 “dynamic read-modify-write adds the same instance as a lock and as a load” 和 attribute.md 的 singleton lock 规则即可。

rubric_passed/rubric_total: 12/12
