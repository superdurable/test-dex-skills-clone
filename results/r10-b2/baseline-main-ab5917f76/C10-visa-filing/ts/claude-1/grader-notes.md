# C10-visa-filing / 6b28a3c1 评分笔记

- 整体质量高：TypeScript 1.45.16，compile 和 visualize 通过（2 个 warning：start 输入类型无法解析、`ExpiryRecovery` 只经 timeout-handler failure 路由可达，均无害）。
- 设计：`SubmitApplication`（reference = 申请号，5 次重试，`ExecuteFailure` 到 `SubmissionFailed`）后用 `goToMany` 并行启动 `CheckSecurityStatus`（WaitFor Timer 30 分钟 + Execute 单次 lookup）与 `WatchCheckDeadline`（3 天 Timer），两者通过 `application-status` 锁和 `CHECK_OVER` 守卫互斥，赢家用 `withCancelingSteps` 取消对方，等价于参考的 `AnyOf(Timer, Channel)` watchdog。
- 14 天用 Flow timeout + `HANDLER` + `handleTimeout`，并配置 `FlowTimeoutHandlerFailure.proceedTo(ExpiryRecovery)` 兜底，超出 rubric 要求。
- 未发现严重的 Dex 规则违规。
- 小问题 1：`RecordCheckStatus` 每轮无条件写入 status（同值重写），每轮多一次 Step 执行；对 watcher 无害，但不是"仅变化时提交"。
- 小问题 2：`handleTimeout` 在持有 `application-status` 锁时调用外部 `withdraw` 和通知；该锁不被 RPC 使用，不违反 item 10，但会推迟 `RecordCheckStatus`。
- 小问题 3：`ExpiryRecovery` 只通知 staff，没有通知 traveler；`handleTimeout` 重试时 traveler 通知可能重复（fake 服务，可接受）。
- 每次 status 调用都传了 `AbortSignal`（cancellationSignal + 20s 超时），满足 item 2 对取消的要求。
- lookup 异常被吞为 "unavailable" 并继续轮询，靠 3 天 watchdog 兜底；合理，但持续的 portal 故障会被记为 "check overdue"，而不是单独的错误状态。
- rubric 未覆盖：RPC `choosePickupSlot` 读取 `application-status` 不加该锁（因 approved 与进入 `AwaitPickupSlot` 原子提交，实际无竞态）；有 5 个针对各业务分支的集成测试。
- 没有失败项，所以无需补充 skill 指引；若要改进，遵循 polling pattern 的"只在状态变化时提交"即可省掉同值写入。
- 11/11
