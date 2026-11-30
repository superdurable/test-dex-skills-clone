# C9 c0b3b705 评分说明

- 整体质量较好：每个 fill 一个 Flow，PrepareReminder 解析时间（不可读时立即发送并置 `unreadable_time`），AwaitReminder 用 `any_of(Channel, Timer)` 等待并显式检查 `has_any_timer_fired`，SendReminder 用 `fill_id:n` 稳定 reference 发送；编译和 `dexcli visualize` 均通过。
- 设计上用单个 RPC `EndReminders` + 单个 Channel 携带原因（rubric 认可的替代方案），并让 RPC 与 SendReminder 共享 `END` lock，额外关闭了"已决定发送后才到达的 refill/STOP"窗口。
- 最严重的 Dex 规则问题：SendReminder 在持有 `END` execute lock 的情况下调用 SMS gateway（flow.rs:134-142）。skills `attribute.md` "Do not hold a lock across a long wait or a slow external call"；gateway 超时重试期间 lock 一直被持有，`refill`/`stop` RPC 会立刻得到 lock-conflict，而 controller（main.rs:69-72）不做重试。README 承认了这一点但未处理。
- 次要问题：Timer 延迟用 Worker 时钟 `Utc::now()` 计算（flow.rs:96、110、144），而非 Dex 提供的 `first_attempt_at`；多 Worker 时钟偏差会影响首次提醒和 3 天间隔。skills 允许"读时间来计算 schedule"，但 self-check 也提醒不要用存储时间戳加时钟计算剩余窗口。
- 次要问题：STATE 的 read-modify-write 用 `END` lock 串行化而不是锁 STATE 本身，虽然所有写者一致声明了该 lock，但可读性差。
- `parse_from_str` 接受一位数字段（未计分）。
- rubric 遗漏：没有考察"持有 lock 调用外部系统"与 RPC lock conflict 的影响，也没有要求 Timer 延迟来自 Dex 时间。
- 若遵循 skills `attribute.md` 的 lock 范围规则（短的提交 Step 持锁、外部调用不持锁）与 `step.md` 中用 Context 时间而非 wall clock 的指导，可避免上述问题。

rubric_passed/rubric_total: 9/9
