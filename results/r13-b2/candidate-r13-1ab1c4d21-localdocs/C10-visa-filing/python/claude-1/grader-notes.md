# C10-visa-filing / 5c944be0 评分备注

- 整体质量：结构清晰，调用了提供的服务（无自写替身）；提交用稳定 reference、5 次重试加 `on_execute_failure_proceed_to`，services-log 中 5 次 refused 后通知员工一次，无重复 apply；轮询采用 WaitFor Timer 形状（WaitFor 只返回 Timer，Execute 内一次 async httpx 查询，带 10s client timeout）；14 天 Flow timeout + HANDLER，handler 有 case number 才撤销；controller 用 `revision` Attribute match 等待变化。
- 最严重的 Dex 规则问题：3 天检查期限用 Worker 时钟计算 `deadline_epoch` 并放入 Step input（`visa/flow.py:85`、`CheckInput.deadline_epoch`），只在每轮查询后比较（`flow.py:126`）。这正是 rubric item 4 列出的失败形态：没有持久 3 天 Timer / watchdog，重试中的查询轮可越过 3 天而不记录 `check overdue`，期限只在下一轮成功查询时才被发现。
- 若遵循 skill `references/core/patterns/polling-and-timers.md` 的 "Deadline watchdog"（"Computing the next round's Timer from a stored deadline does not cover that retrying round"，以及 "neither the checkpoint nor the input carries one"），用 Join + `AnyOf(JobResult.forFirstBranch, Timer(3 days))` 即可避免该失败。
- 次要问题（rubric 未计分）：`wait_for` 里读 `datetime.now()` 计算剩余时间，把期限逻辑混入 WaitFor；`CheckSecurity` 走默认 retry policy，查询持续失败时会在默认总时长后直接失败 Flow（无 execute failure route）。
- 次要问题：RPC 以 `pickup-slot` 为 lock，但读写的 `state`/`revision` 未加锁，`AwaitPickup` 写 `state` 也无锁（visualize 报 `lock_requirement_not_declared`）；`revision` 的读写由辅助函数完成（`unused_resource` 警告为误报）。
- 次要问题：通知服务无去重 key，恢复 Step 和 timeout handler 重跑会重复发送通知（README 已说明，与参考答案一致，可接受）。
- rubric 未覆盖的优点：`revision` 计数器让 watcher 能感知所有可见变化（含 state 变化），而不仅是 check-status。
- 10/11
