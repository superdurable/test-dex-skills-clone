# C9-refill-reminders / a2893df7 评分说明

- 整体质量较高：Rust 编译和 `dexcli visualize` 都通过；每个 fill 一个 Flow，`SendReminder` 每次 Execute 发一条后 `go_to(self)`，WaitFor 用 `AnyOf(Timer, RemindersEnded.for_one())`，Execute 先查 `END_REASON` 再用 `has_any_timer_fired()` 显式确认 Timer。
- 不可读时间走"Execute 先解析、退回 `flow_started_at` 立即发送"的可接受替代方案，并设置 `chosen_time_unreadable`；时区用 `chrono_tz` 计算绝对时刻，DST 歧义也按不可读处理。
- 最严重的 Dex 规则问题（第 2 项失败）：`SendReminder` 的 Execute 声明 `execute_lock(END_REASON.lock())`（flow.rs:153），并在持锁期间调用 SMS gateway（flow.rs:194-202）；而 `RecordRefill`/`RecordStop` 也拿同一把锁（flow.rs:98-99）。发送和重试期间 refill/STOP RPC 会被 lock conflict 拒绝。visualize 已报 `locked_method_external_call` 警告，README 承认这个警告但用"本地调用很快"为由保留，controller 靠 15 秒重试兜底。
- 正确做法见 skill `dex-app-builder/SKILL.md`"No external call under a lock that an RPC takes"和 `references/core/attribute.md:48`：在持锁的 Step 里决定并提交发送，再到下一个不持锁的 Step 调用 SMS；或者干脆不加锁，接受"已决定的发送可以完成"（rubric 的设计 1）。
- rubric 没覆盖的点：幂等 reference 用的是 `context.run_id()` 而不是 Flow ID（flow.rs:190）。skill `references/core/flow.md:11` 说 Run ID "Diagnostic only"，`references/core/step.md:201` 建议用 Flow ID 加 Flow 开始时间。这里每个 fill 只有一个 run，重试时也稳定，所以判第 3 项通过，但不符合 skill 的推荐。
- rubric 没覆盖的点：WaitFor 用 `Utc::now()` 计算剩余时长，没用 Dex 提供的时间；时长仍然落在目标时刻，不影响正确性。下一次提醒的基准取 gateway 返回的接受时间（fake 的 receipt mtime）加 72h，Flow 依赖了 gateway 返回值。
- 优点：fake gateway 模拟"发送后超时"，并用同一个 reference 重发；发送计数和下次到期时间在同一个 Sync Execute 里一起提交；controller 用 request ID 加 `ignore_already_started` 保证启动幂等。
- 8/9
