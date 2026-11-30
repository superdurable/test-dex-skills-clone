# 6e94863d / C5-supplier-confirmation 评分备注

- 整体质量高：采用 item 1 的等价变体（回复窗口 (a)）。单个 `submit_action` RPC 持有 `DECISION.lock()`，与 `AwaitDecision` 的 `execute_lock_attributes` 共用一把锁；窗口打开（status `waiting`）时在同一 commit 里记录结果并 publish `DECISION_RECORDED`，之后的调用一律返回已定结果。
- Timer 分支在锁内先看已接纳的回复，没有回复时必须 `has_timer_fired()` 才置为 cancelled，否则抛错，没有从“未定结果”推断超时。
- fulfilment 只在 confirmed 分支的 Execute 里调用，用 PO 号作 key，另加稳定的 `Idempotency-Key`；services-log 4 次调用，每个 key 只 applied 一次。
- 最严重的 Dex 规则问题：无硬性违规。值得记录的是 `wait_for`（purchase_order.py:129-133）用 `datetime.now(UTC)` 算 Timer 时长 `flow_started_at + 48h - now`。它锚定 Dex 的 run 开始时间，结果等价，只受 Worker 和 Server 时钟偏差及 1 秒取整影响。按 skill“Timer deadline = WaitFor 结果的 Server 时间戳 + duration”，直接用 48h 更简单，也不依赖 Worker 时钟。
- RPC 内的硬截止判断（:200）用 Worker 时钟与 `flow_started_at + 48h` 比较，这符合 skill 的 hard cutoff 写法（窗口 RPC 比较时钟与 Flow 的截止时间），结果等价。
- `dexcli visualize` 报 `lock_requirement_not_declared` 警告。两个写入方都持同一把锁，README 已说明原因；不影响评分。
- rubric 没覆盖的问题（不好）：`HandOffToFulfilment` 重试 5 次后没有失败路由，run 会以失败结束，而业务结果仍是 confirmed。README 承认了这一点，但没给运维补偿路径。
- rubric 没覆盖的优点：区分 buyer_cancelled 和 response_deadline_expired；controller 对 `RpcLockConflictError` 做有界退避；把 closed/closing 错误映射为“已定结果”；start 用固定 request_id 和 `ignore_already_started`。
- “同时到达”只能通过一次提交两条 note 来表达（`simultaneous`），分开提交的请求按 commit 顺序决定，符合定义 (a)。
- 无失败项，因此不需要指出某条 skill 指导。
- 13/13
