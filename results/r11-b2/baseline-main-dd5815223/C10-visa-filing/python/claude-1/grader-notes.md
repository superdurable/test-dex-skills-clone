# 2b055091 / C10-visa-filing 评分说明

- 总体质量高：采用 WaitFor Timer polling（30 分钟一轮，Execute 内一次 lookup，30s method timeout），3 天 watchdog 与 poller 由同一个 `go_to_many` 启动，`RecordCheckResult` 与 watchdog 共享 `state` lock 并检查 `CHECKING`；14 天 Flow timeout + handler；提交、通知、撤案都有稳定的幂等 key；timeout handler 还配了失败路由 `ExpiryCleanupFailed`。
- 已核对 dex-python-sdk 1.45.17 wheel：`AttributeMatch.greater_than`、`FlowTimeoutHandlerOptions.on_failure_proceed_to`、`with_canceling_steps`、`Timer.by_duration(condition_id=)` 都存在；`graceful_complete` 会等待已调度的 Step 完成。
- 没有发现违反 Dex 规则的严重问题。较小的竞态：`CheckStatus` 在加锁前就把 `check-status=approved` 提交了，若 3 天 Timer 恰好在它与 `RecordCheckResult` 之间触发，屏幕会出现 `check-status=approved` 而 `state=check overdue` 的不一致（参考答案在锁内写 `check-status`，避免了这一点）。
- 另一个窄窗口：watchdog 只取消 `CheckStatus`，不取消 `ContinueAfterLookupFailure`；若此刻正处于 lookup 失败恢复，polling 会继续，`NotifyCheckOverdue` 的 `graceful_complete` 会一直等，极端情况下被 14 天 handler 改写为 `expired`。用 `force_complete` 或同时取消该 Step 可避免。
- timeout handler 在没有 case number 时仍按提交 reference（Flow ID）撤案，偏离 rubric 的"无 case number 时跳过"，但覆盖了提交进行中的情况且幂等，按等价设计判为通过。
- 撤案 reference 与提交 reference 相同（都是 Flow ID），真实 portal 上可能需要区分；fake 中无影响。
- 状态 lookup 是 async 调用，可被 asyncio cancellation 中断，不需要额外 client timeout。
- rubric 未覆盖：`check-status` 与 `state` 两个 Attribute 之间的一致性；恢复 Step 与取消列表的完整性。可参考 skills 中 deadline watchdog 模式"结果在共享 lock 下提交"的指导，把状态写入也放到加锁的 commit Step 里。
- visualize 有一个 `unreachable_step` warning（`ExpiryCleanupFailed` 仅由 timeout handler 失败路由到达），属于预期。

rubric_passed/rubric_total: 11/11
