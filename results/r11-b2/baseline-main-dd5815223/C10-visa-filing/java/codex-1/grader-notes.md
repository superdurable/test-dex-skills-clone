# C10-visa-filing / 28b71064 评分说明

- 整体质量：结构清楚，编译和 `dexcli visualize` 都通过。提交 Step 用稳定 reference、5 次重试加 `ExecuteFailure` 路由；轮询走 WaitFor Timer 形态（WaitFor 只返回 Timer，Execute 内做一次 lookup）；状态变化提交到 `application-state` Attribute 并递增 `revision`，controller 用 `waitForAttributeMatch` 等待变化；14 天用 Flow timeout + `handleTimeout`，再转到不加锁的 `WithdrawCase` / `NotifyTraveler` Step 做外部调用，设计合理。
- 最严重的 Dex 规则问题：3 天期限是 `SubmitToConsulate` 用 Worker 时钟算出的 `Poll.deadline`，放在 Step input 里，由 `CheckConsulateStatus` 用 `Instant.now()` 比较（`VisaApplication.java:204-205, 236-262`）。没有 deadline watchdog Step，也没有独立的持久 3 天 Timer。skill 明确说 input 和 checkpoint 都不带 deadline，"由存储的 deadline 计算下一轮 Timer"覆盖不了正在重试的那一轮（`references/core/patterns.md` Polling 和 Deadline watchdog 两节）。
- 第二个失败：轮询 Step 的 Execute 锁是 `application-state`，RPC `selectPickup` 也锁它，而 Execute 在锁内调用 `services.lookup`；`NotifyOverdue`、`RecordSubmissionFailure` 也在同一把锁内通知员工。违反 SKILL.md 的 "No external call under a lock that an RPC takes"。
- 其他扣分外的观察：各 Step 都有 `beforeDeadline()`，用 Worker 时钟重复检查 14 天，属于 skill 反模式"手写与 Flow timeout 重复的 deadline"（Flow timeout 仍是主机制，所以第 8 项通过）。
- 超时后轮询还会继续，之后仍可能批准（`APPROVE_AFTER_OVERDUE`）；业务上可以接受，但和参考方案（超时直接 ForceFail）不同，rubric 没覆盖这一点。
- `submission failed`、`refused`、`expired` 都用 `forceComplete` 结束，没有用 `forceFail`，rubric 不计分。
- fake lookup 是阻塞调用，没有 client timeout（rubric 只建议、不计分），只靠默认 Execute method timeout 兜底。
- Flow ID 是 `visa-` 加 application number 的 SHA-256，可以从 application number 推导，但运维不便于直接辨认。
- 第 4 项失败，照 skill 的 "Deadline watchdog"（`GoToMany` 同时启动轮询 Step 和 watchdog，watchdog 等 `AnyOf(Timer(3 days), 完成 Channel)`，和记录结果的 Step 共用锁）就能避免；第 10 项失败，照 "decide and commit under the lock, then call in the next unlocked Step"，或者给轮询 Step 去掉 RPC 也要的锁，就能避免。
- rubric_passed/rubric_total: 9/11
