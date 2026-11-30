# 2dc715ff C10-visa-filing 评分笔记

- 总体质量高：采用 WaitFor Timer 轮询形态（`PollCheck` 一次 lookup + `RecordCheck` 短 Step 提交变化），3 天 deadline 由与轮询并行启动的 `CheckDeadline` 持久 Timer 保证，与 `RecordCheck`、RPC、timeout handler 共用 `application-state` 锁，不会给已出结果的检查记 `check overdue`。
- 14 天用 Flow timeout + `FlowTimeoutPolicy.HANDLER`，handler 记 `expired`、取消活动 Step、按稳定 reference 撤案并通知旅客；controller 用 `state-revision` Attribute match 等待变化并读取当前状态，自带验证日志覆盖批准、拒绝、提交失败、超期、过期五条路径。
- 最严重的 Dex 规则问题：无硬伤。较小问题：3 天截止时间 `check_due_at` 在 `SubmitApplication` Execute 里用 Worker 时钟算出并经 input 传入，`CheckDeadline.wait_for` 再用 Worker 时钟换算剩余时长（visa_flow.py:124,225）；Timer 提交后是持久的，但 Worker 间时钟偏差会直接平移 deadline，直接用 `Timer.by_duration(3 days)` 更简单。
- `past_application_deadline` 在多个 Step 和 RPC 里用 Worker 时钟重复判断 14 天；因 DeadEnd 不会关闭 Flow（skills step.md「Step decisions」），最终仍由 timeout handler 记 `expired`，无害但多余。
- `PollCheck` 用默认 retry policy，lookup 持续报错超过默认总时长时 Step 失败且没有 failure route，Flow 会失败而不是走到 `check overdue`；rubric 对 WaitFor Timer 形态不评此项。
- 同步 Python 的 `lookup_check` 无法感知取消，也没有客户端超时（rubric 推荐、不计分）；fake 返回固定值，实际接入时应加。
- 业务选择：超期后继续轮询直到 14 天，之后的批准会覆盖 `check overdue` 状态；`withdraw_case` 在没有 case number 时也按 reference 调用，可覆盖提交在途的情形，均可接受。
- rubric 未覆盖：`state-revision` 在同一提交里随每次状态变化递增，watcher 不会漏掉同值重写以外的变化，设计干净；`RecordCheck` 每 15 分钟都取一次共享锁，即使状态未变。
- 若遵循 skills `step.md`「WaitFor may make read-only... The Timer is durable once WaitFor's result commits」和 `timer.md` 直接用固定时长 Timer，可避免 Worker 时钟传 deadline 的问题；遵循 `patterns.md` Polling 中给轮询 Step 设足够 retry 预算，可避免 lookup 故障提前结束 Flow。

rubric_passed/rubric_total: 11/11
