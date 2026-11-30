# 3b5bc8cd / C19-exam-sheet-marking 评分说明

- 整体质量较高：会话 Flow `MarkingSessionFlow` 加独立顶层评分 Flow `SheetGradingFlow`（Flow ID `grading-{number}`），同一 Registry 注册；单个调度 Step `DispatchSheets` 在 `session-progress` 锁下预留最多 10 个槽位，锁内 Execute 不调用外部系统，启动和观察评分放在无锁的 `StartGrading` / `ObserveGrading`，符合 attribute.md 的锁规则。
- 结束规则用"锁内计数器 + status=ended 同一提交 + RPC 同锁检查 status"实现，而不是 `ForceCompleteIfChannelsEmpty`；推演后无丢单窗口，按等价机制判第 5 项通过。
- 2,000 上限用两个 Channel（每 1,000 个位置交替）加锁内计数器，并发 RPC 不会超限；锁冲突报告为 `retry_later`。
- 最严重的 Dex 规则问题：admission RPC `submit_sheet` 自己维护单独的 waiting 计数器以及 `admissions` / `grading-number-busy` map（session.py:237-238, 82-84），违背 skill patterns.md:273 "Do not keep a separate waiting counter" 和 RPC 只校验、读 size、publish 的规则；dexcli 也给出 `lock_requirement_not_declared` 警告。第 9 项因此不通过。
- 遵循 skill 的 Short-lived parent / Long-lived parent 骨架（RPC 读 Channel size 后 publish，计数只由 Step 在锁内改，结束用 `forceCompleteIfChannelsEmpty`）即可避免这一失败。
- rubric 没覆盖的问题：`ObserveGrading` 用 10 秒 long-poll `wait_for_flow` 加 `go_to` 自身循环，一小时的评分会产生约 360 次 Step 执行，history 偏重；`StartGrading`/`ObserveGrading` 用 `graceful_complete` 结束分支而不是 `DeadEnd`，因调度 Step 始终活跃而不影响行为，但语义不够清晰。
- rubric 没覆盖的加分/超范围：额外实现了重评（regrade）、会话结束后的 `regrades-{session}` 队列（该 Flow 永不自行结束）、请求去重和 conflict 检测，超出需求但不影响评分。
- 8/9
