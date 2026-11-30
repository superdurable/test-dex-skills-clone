# be763ea1 / C9-refill-reminders 评分说明

- 整体质量较好：一个 Flow 对应一张处方（`PrescriptionReminderFlow`）。流程是 `PlanFirstReminder` → `AwaitReminderTime`（AnyOf(Timer, `end-signal`)）→ `SendReminder` 循环。SMS reference 用 `<flowId>-reminder-<n>`，日志里 timeout_after_apply 之后的重试被网关当作 duplicate 丢弃（没有重复发送）。compile 和 visualize 都通过。
- 最严重的问题（第 2 项不通过）：用的是 rubric 的设计 (2)，Execute 和两个 RPC 共用 `END_REASON.lock()`，SMS 在不加锁的下一个 Step 里发，这部分正确。但 RPC 没设 `lock_wait`，server-zd 0.1.38 之前的版本锁冲突时会立即拒绝。controller（`service.rs:93-100`）被拒后既不带同一 request ID 重试，也没有留下结束记录，只返回 503。患者回复的 STOP 没有人工调用方会重试，所以这次 STOP 会丢失，提醒继续发送。
- Timer 的 delay 由 Worker 时钟 `now_secs()` 算出（`flow.rs:236`），没用 Dex 提供的 `first_attempt_at()`。rubric 不强制，但这样 Timer 会受 Worker 与 Server 的时钟偏差影响。
- rubric 没覆盖的问题，不好的一面：后续提醒按绝对时刻表算（anchor + 3n 天）。Worker 停机超过 3 天后，每个已过期的 occurrence 都会 `skip_immediately`，患者会连续收到几条补发的提醒，违反了每 3 天一条的间隔。
- rubric 没覆盖的问题，不好的一面：`SendReminder` 重试 2 小时后进入 `SkipFailedReminder`，跳过这一条，并另记 `failed-count`。这是合理的业务取舍，但 prompt 没有要求。DST 空档时刻被顺延 1 小时，不算作 unreadable（不计分）。
- rubric 没覆盖的问题，好的一面：处方 ID 有输入校验；`end()` 实现"第一个结束原因生效"，RPC 幂等；启动默认 `IdReusePolicy::Default`（等同 Disallow），所以 reference 不会因 Flow ID 复用而冲突。
- 哪些 skill 指引能避免这些问题：SKILL.md「Repeated execution, snapshots, and locks」写明锁冲突时调用方要用同一 request ID 加 backoff 重试，或报告 busy。STOP 这种不能被拒的调用应由 controller 重试，或者干脆用设计 (1)，不加锁。Rust `primitives.md` 指出 `first_attempt_at()` 这类 Context 时间可用于计算 delay，不用 Worker 时钟。
- 8/9
