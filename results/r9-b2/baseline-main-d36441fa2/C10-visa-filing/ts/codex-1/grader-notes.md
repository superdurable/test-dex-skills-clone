# C10-visa-filing / 52c283cf 评分说明

- 总体质量高：采用 WaitFor Timer 轮询形态（`PollSecurityCheck` 每轮一次 lookup，`RecordCheckResult` 在 `stateLock` 下与已提交状态比较），提交用 `flowId` 做幂等 reference、5 次重试加 `ExecuteFailure` 恢复路由，14 天 Flow timeout 配 handler，3 天 watchdog 由 `goToMany` 启动一次并与结果 Step 共享锁。compile 和 visualize 都通过。
- 状态先提交到 `applicationState.checkUpdates`，再由无锁的 `PublishCheckUpdate` 写 Stream；controller 把 Stream 只当唤醒信号，内容从 Attribute 读，Stream 从不是唯一记录，设计比参考更稳。
- 没有发现违反 Dex 规则的硬伤。较值得注意的风险：`PollSecurityCheck` 用默认重试策略（4 小时总时长），portal lookup 持续出错时 Flow 会在没有业务状态的情况下失败（rubric 未计分）；skills 的 step.md「Retries and timeouts」和 Polling 模式建议给轮询 Step 配足够长的重试预算。
- watchdog 用 `withCancelingSteps` 取消，而不是 `AnyOf(Timer, Channel)`，保证相同（共享锁加 execute 内的已完成检查），按等价机制通过。
- 业务解释差异（未计分）：记录 `check overdue` 后轮询继续，迟到的 approved 会把状态改成 `awaiting pickup` 并进入取件；参考设计在 overdue 时 `forceFail`。题目没要求停止，但 overdue 记录可能被覆盖，最好在 notes 或 README 说明。
- 各 Step 里的 `isPastDeadline`（Worker 时钟加 `flowStartedAt`）与 Flow timeout 重复；因为 `deadEnd` 不会关闭 Flow，handler 仍会触发，所以无害但多余。
- 3 天截止时间用 Worker 时钟算出并存入 Attribute，watchdog 的 waitFor 再按剩余时间建 Timer；Timer 提交后是持久的，只有不同 Worker 之间的时钟偏差这一小误差。
- 超时撤回不在没有 case number 时跳过，而是按提交 reference 撤回，能覆盖提交已被 portal 接受但还没记录的情况，比参考更完整。
- fake 的 lookup 是同步调用，不接 `AbortSignal`；在 WaitFor Timer 形态下由 Execute method timeout 兜底，可以接受。
- 当 final 结果在截止时间之后才观察到时，watchdog 仍会通知员工 `check overdue` 但不改状态，属合理的边角处理。
- rubric 没覆盖的地方：RPC 的幂等返回（同一 slot 重复选择返回 accepted）、controller 处理 lock conflict 重试和 Flow 已关闭的情况，都是加分项。

rubric_passed/rubric_total: 11/11
