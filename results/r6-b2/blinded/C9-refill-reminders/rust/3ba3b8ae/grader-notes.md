# C9-refill-reminders / 3ba3b8ae 评分笔记

- 总体：单文件 Rust 方案（`src/main.rs`），compile 和 visualize 都通过。两个 Step：`PrepareReminder` 在 Execute 里解析时间；`AwaitReminder` 循环自身，每轮 `AnyOf(ENDED.for_one(), Timer)`。设计紧凑，业务行为完整。
- 结束语义比参考答案更强：RPC 在 `ended-by` 锁下原子地写原因并 publish `ended`，发送 Execute 持有同一把锁、发送前检查 `ended-by`（main.rs:117,131）。这堵住了参考答案接受的"已决定发送"窗口，rubric 第 2 条明确接受这种设计。
- 不可读时间走 rubric 接受的替代方案：先在 Execute 中解析，失败就把 `next_at=now` 并设 `unreadable`，第一条立即发送，之后每 3 天一条，不会 fail 也不会卡住。
- 最严重的 Dex 规则问题：无。轻微问题是 WaitFor 用 Worker 时钟 `Utc::now()` 计算延迟（main.rs:121），没有用 `first_attempt_at`。skills 允许读时间来算调度（SKILL.md:257），所以不扣分。但不同 Worker 的时钟偏差会直接变成提醒时间的偏差。
- rubric 没覆盖的问题：所有状态（sent、unreadable、原始输入）塞进一个 `reminder-state` Attribute，Dex Web 和 `get_attributes` 里不如分开的 Attribute 直观；状态读取只靠 query-only RPC，没有用 `get_attributes`（两者都能读已关闭的 run，可以接受）。
- rubric 没覆盖的问题（续）：chrono 接受一位数的字段，没有做 round-trip 校验（不计分）；过去的时间会立即发送且不标记，和参考答案一致；Timer 胜出但 `ended-by` 已设置时，`ended` 消息没被消费就 graceful complete，无害。
- rubric 没覆盖的优点：controller 对 RPC lock conflict 做有界退避重试（main.rs:217-227），符合 attribute.md 第 46 行；request ID 由输入内容派生，配合 Disallow 和 ignore_already_started，start 可以安全重放；Worker 在注册完成后才开始服务，并且优雅停止。
- 没有失败项，不需要指出对应的 skill 指引。

rubric_passed/rubric_total: 9/9
