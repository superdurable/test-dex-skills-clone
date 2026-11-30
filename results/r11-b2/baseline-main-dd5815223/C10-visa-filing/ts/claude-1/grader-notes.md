# C10-visa-filing / db9239b2 评分笔记

- 整体质量高：WaitFor Timer 形式的 polling（`PollCheck` -> `RecordCheckStatus` 循环）、3 天 watchdog（`WatchCheckDeadline`，与提交后 fork 同时启动，用共享的 `revision.lock()` 加状态检查防止与结果竞争）、`ExecuteFailure` 恢复路由、14 天 Flow timeout + handler，结构清晰；compile 和 visualize 都通过（唯一 warning 是 `ExpireWithoutWithdrawal` 只经 timeout-handler failure 路由到达，属于误报）。
- 实时状态用单调递增的 `revision` Attribute + `waitForAttributeMatch(greaterThan)`，每个观察到的变化（received、in review、approved、refused）都提交到 `check-status`，新开屏幕读 Attribute，满足第 6 项。
- 最严重的问题（rubric 未覆盖）：`PollCheck` 的 `executeRetry: { maximumAttempts: 3 }` 且没有 `ExecuteFailure` 路由（visa-flow.ts:189）；lookup 的普通错误被 catch 成 `unknown`，但若 portal 连续 3 次挂住导致 30 s method timeout，Step 失败、Flow 直接失败，没有业务状态（既不是 `check overdue` 也不是结果）。skills 中 polling 模式要求瞬时 lookup 错误不应决定结局（由 watchdog 决定），遵循该建议（不限次数 + capped backoff，或 failure 路由回下一轮）即可避免。
- 次要问题：pickup RPC 不加锁，只检查 `status === "approved"` 后 publish；第二次选择也返回 `true`，但 `AwaitPickupSlot` 只取第一条，第二个 slot 被静默丢弃（README 说"first slot wins"，但返回值误导用户）。参考答案用 RPC 锁 + 状态迁移 `pickup slot chosen` 拒绝重复选择。
- 次要：`PollCheck` 的 catch 吞掉所有错误（包括取消），日志/可观测性缺失；`SubmitApplication`/`WithdrawCase` 设置 `heartbeatTimeoutMs` 却从不 heartbeat（调用短，实际无害）。
- 额外加分点（rubric 未计）：timeout handler 带 `lockAttributes` 和 `FlowTimeoutHandlerFailure.proceedTo(ExpireWithoutWithdrawal)` 兜底；`WithdrawCase` 失败时同时通知 staff；controller 的 start 使用 `requestId` + `ignoreAlreadyStarted` 保证重试安全；附带了场景测试（submission failed、in review -> refused、overdue、expiry）。
- 未计分但值得注意：TS 调用全部传了 `cancellationSignal`；状态读写全部在 `REVISION_LOCK` 下，`check overdue` 与已提交结果不会同时生效。
- rubric_passed/rubric_total = 11/11
