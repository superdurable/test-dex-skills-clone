# C19 exam sheet marking - 4b0e1876 评分说明

- 总体：compile 与 visualize 都通过。设计和参考答案不同：单个 Attribute `session_state` 保存 waiting 列表、active 列表和 graded 计数，所有准入、派发、结束都在同一把 `STATE.lock()` 下完成；grading 是 Client 启动的顶层 `GradingFlow`（稳定 Flow ID + 稳定 request_id + `ignore_already_started`），父 Step 用带 heartbeat 的长 Execute 轮询 `wait_for_flow`。并发上限 10、2,000 硬上限、结束时不丢 sheet，这几项保证都成立。
- 结束规则：`RecordGrade` 在锁内看到 waiting 和 active 都空时 `force_complete`（marking.py:124-127）；`send_sheet` 是带同一把锁的 transactional RPC，要么先提交（被看到），要么在 Flow 关闭后被拒，所以作为 `ForceCompleteIfChannelsEmpty` 的等价机制判过。
- 最严重的 Dex 规则问题：等待队列（最多 2,000 个 sheet）放在一个 Attribute 的 list 里，每次 send / record 都整体重写（marking.py:25,151），违反 channel.md「Channel 用于 queued intent，Attribute 用于当前状态」；RPC 还直接派发 `GradeInSession`（marking.py:148），不是只做校验、读 size、publish。第 9 项因此不过。
- visualize 有 `lock_requirement_not_declared` 警告：`session_state` 的写入方都声明了同一把锁，但 Attribute 本身没声明 `writes_require_lock`。
- rubric 没覆盖的问题：单个 grading 失败或 `FlowAlreadyStartedError` 时 `GradeInSession` 用 `force_fail` 让整个 session 失败（marking.py:95,104），队列里的其他 sheet 都不会被评分；`GradingFlow` 启动时没设 Flow timeout（flow.md:116 要求每个 child 都有自己的 timeout）；Client 通过 `lambda: client` 延迟绑定（controller.py:25-29），不是干净的构造注入。`GradeInSession` 的重试上限是 5 次，Worker 多次重启就会耗尽，同样会让 session 失败。
- rubric 没覆盖的优点：sheet 去重、start 和 RPC 都有稳定 request_id，控制器对锁冲突做有界退避重试，空批次和超过 2,000 的批次在启动前就拒绝。
- 照着 skill 做就能避免的问题：patterns.md「Short-lived parent」骨架（Channel `Requests` + 固定 N 个 worker Step + 加锁计数器 + `forceCompleteIfChannelsEmpty`）可以避开 Attribute 队列和 RPC 派发；flow.md「Child jobs with their own identity」要求父 Flow 持久地拿到 child 结果，并给 child 设 Flow timeout；error-handling 的思路是单个 child 失败只记录下来，不让父 Flow 失败。

rubric_passed/rubric_total: 8/9
