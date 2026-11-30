# d2daa3d9 / C8-parking-revenue-sync 评分笔记

- 总体质量较高：一个 Flow 对应一个协议；ScheduleExport 用 `go_to_many(RunExport, ScheduleExport)` 在同一决策里启动导出和下一次等待，采用锚定排程（`due_at + PERIOD`）避免漂移；run-now/skip 用两个 Channel 进入 `AnyOf`；`RunExport` 用 `<flow id>/export-<n>` 作为 ledger 引用，`RetryPolicy(maximum_attempts=3, total_duration=7h)` 并显式覆盖三次 2 小时尝试；失败经 `on_execute_failure_proceed_to` 进入按导出号分键的 `ChannelMap` 等待；`CollectProgress` 作为 `STATUS` 唯一写者统计 done 并用 `graceful_complete` 收尾。
- 最严重的 Dex 规则问题（第 8 项失败）：`decide_failed_export` 只读未加锁、由 `CollectProgress` 异步刷新的 `STATUS` 快照，既不加锁也不在同一提交里认领该导出（flow.py:256-261）。同时发出的 retry 和 skip 都会被接受，残留的消息会决定该导出下一次失败，README 也承认了这一点。
- 若遵循 skills 中 RPC 加锁的模式（RPC 对该导出的 AttributeMap 实例加锁并在调用时 load，检查“正在等待决策”后在同一提交里认领），可避免该失败。
- rubric 未覆盖的优点：用 `EVENTS` Channel 汇聚事件、单写者维护状态，省去 Execute 锁；`StepDurability.SYNC`、heartbeat 超时覆盖 2 小时静默调用；controller 用 `IdReusePolicy.DISALLOW` + `request_id` 幂等启动。
- rubric 未覆盖的小问题：export 数量的正数校验只在 controller（controller.py:80），Flow 本身对 0 或负数仍会跑一次导出后结束；没有 `pyproject.toml`/依赖声明；最后一槽之后的 run-now/skip 消息会残留在 Channel（不计分）。
- `wait_for` 用 `datetime.now()` 计算剩余时长，只用于排程，不访问外部系统，符合“读时间计算排程可以”的规则。

rubric_passed/rubric_total: 11/12
