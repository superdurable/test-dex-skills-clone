# C10-visa-filing / c53f7f25 评分说明

- 整体质量高：Python async SDK，调用提供的 portal 和 notifications 服务（`services.py`），无自写 stand-in；compile 与 `dexcli visualize` 均通过（仅 `visa-revision` 一个 unused_resource warning）。
- 提交：Execute 内用 `context.flow_id` 作 reference，5 次重试后经 `on_execute_failure_proceed_to` 进入 `RecordSubmissionFailure` -> `NotifyStaff`；服务日志无重复 apply、无多 reference。
- 轮询采用 WaitFor Timer 形态：WaitFor 只读状态并等 Timer，Execute 做一次查询，10s method timeout + httpx 5s timeout，async 可取消。
- 3 天期限没有用 watchdog Step，而是在提交时把 `check_due_at` 写入 `visa-state` Attribute，并把轮询 Timer 截断到该时刻，由轮询 Execute 在 STATE 锁下记录 `check overdue`。机制不同但持久、跨重入有效、不会覆盖已提交结果，按等价设计判通过。期限基于 Worker 时钟，时钟偏差会有轻微误差。
- 业务语义可议点（rubric 未覆盖）：`check overdue` 后继续轮询，之后的 approved/refused 会把 `status` 改成 `awaiting pickup` 或 `refused`，只保留 `check_overdue=true` 标志；参考答案在 overdue 时 ForceFail。README 说明了这一选择。
- 最严重的 Dex 规则问题：无严重违规。轻微：`SubmitApplication`、`PollSecurityCheck`、`WithdrawCase`、`NotifyTravelerOfExpiry` 都持 `visa-state` 锁跨 HTTP 调用，timeout handler 也声明该锁，会被延迟数秒到约一分钟（提交重试）；RPC 不取锁，因此不触犯 item 10。遵循 skills `attribute.md` 「在锁内决定并提交，外部调用放到下一个无锁 Step」可以避免。
- 通知服务没有去重键，`NotifyStaff`/`NotifyTravelerOfExpiry` 重试时可能重复发送；这是服务限制，README 已注明。
- 多个 Step 用 Worker 时钟 `past_deadline()` 返回 `dead_end`；按 skills，DeadEnd 不关闭 Flow，timeout handler 仍会运行，因此没有竞态问题。
- rubric 没检查的优点：Timing 只能缩短期限的校验、start request_id 去重、`ignore_already_started`、watch 在 Flow 关闭后结束。
- rubric 没检查的不足：pickup RPC 不加锁，并发两次选择会留下多余的 Channel 消息（无害）；PollSecurityCheck 没有显式 retry policy，用默认值。

11/11
