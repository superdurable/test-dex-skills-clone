# 7c8376b3 / C8-parking-revenue-sync 评分笔记

- 整体质量高：一个 Flow 一个 agreement，`ScheduleExport` 用 `any_of(Timer, EXPORT_NOW, SKIP_NEXT)` 等待并 `go_to_many` 同时启动 export 和下一次等待；reference 由 `flow_id` + 序号构成；3 次重试 + 7h `total_duration` + `ExecuteFailure` 路由到 `RecordFailure` -> `AwaitDecision`；`RecordSettled` 统计 done 并在全部结清后 `graceful_complete`。
- 决策 RPC 在 `BOARD` 锁下检查并标记 `decision_requested` 后再 publish，同一 commit，保证每次失败只接受一个决定；锁只加在短 Step 上，没加在长时间运行的 `ExportToLedger`，避免锁跨重试 backoff。
- 最严重的 Dex 规则问题（rubric 未覆盖）：`ScheduleExport.execute` 把目标放进 `StepMovement` 局部变量 `work` 再传给 `go_to_many`（flow.py:135-147），analyzer 解析不出，`dexcli visualize` 报 4 个 `unreachable_step`，Dex Web Definition 图里 export/恢复/结清分支全部断开。遵循 fdg-authoring.md「Steps the analyzer can read」的 Resolvable targets / Fan-out 规则（在 decision 里直接写 analyzer 能读的 movement）即可避免。
- 次要问题：`export_now`/`skip_next` 的 gate 只读未加锁的快照（flow.py:248-253），并发两次调用都能 publish，残留消息会让下一次 export 立即触发；`datetime.now()` 用作窗口截止时间（flow.py:130），skill 建议 identity 用 `flow_started_at`，这里只用于业务窗口，影响小；`execute_method_timeout` 正好 2h，没给 2 小时上限留余量；`total_exports < 1` 时静默完成而非拒绝启动。
- 好的地方 rubric 没体现：skip 的时段并入下一次 export 的窗口；start 使用 `request_id` + `ignore_already_started` 做幂等启动；RPC 对已关闭 Flow 做了错误映射。
- 12/12
