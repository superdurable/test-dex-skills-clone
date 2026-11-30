# 9d65ecb3 / C8-parking-revenue-sync 评分笔记

- 总体质量高：一个 `ParkingAgreement` Flow，`ScheduleExport` 用锚定截止时间的 Timer，`GoToMany(ScheduleExport, BookExport)` 保证慢导出不漂移；ledger reference 由 FlowID + 序号构成；重试 3 次 + 7h TotalDuration + `ExecuteFailure` 路由记录 `RecoveryError().Detail`；最后用 `GracefulComplete`，失败项未决时 Flow 保持打开。
- 设计与参考不同但等价：run-now/skip 不是两个 Channel，而是 RPC 在 `progress` 锁下写 `Pending` 并发布一个 `schedule-wake` Channel；Execute 用锁内的 `Pending` 判定，加上 RPC 带序号参数，Timer 与 RPC 的竞争被正确关闭，遗留唤醒消息由 `HasTimerFired()` 检查后 GoTo 自身吸收。
- 人工恢复没有 operator-wait Step：`RecordFailure` 记录后 `DeadEnd`，`RetryFailed`/`SkipFailed` 通过 `RPCResult.NextSteps` 重启分支；读删同一提交，所有 `failed-exports` 写者共用 `progress` 锁，并用 `Round` 防止旧决定作用到下一次失败——与参考的 instance 锁等价。
- 最严重的 Dex 规则问题（轻微）：`agreement-progress` 和 `failed-exports` 未声明 `dex.WritesRequireLock()`，visualize 报 2 个 `lock_requirement_not_declared` 警告；实际写者都持同一把锁，行为正确。
- 其他小问题：测试钩子 `Reject`/`fake-rejections` 进入了生产 Flow 输入和持久 Attribute；`ExecuteMethodTimeout` 恰好 2h，对"最多 2 小时"的导出没有余量；trigger-now 的 RequestID 只按序号固定，被拒后同序号再请求会重放旧拒绝。
- rubric 未覆盖：RPC 中用 `time.Now()` 作为动作时间（锁定 RPC 的请求 ID 重放会返回记录结果，可接受）；`WaitFor` 用 `time.Until(due)` 计算锚定 Timer，重试幂等。
- 若遵循 skills `core/attribute.md` Locks 一节（声明写锁要求）可消除 visualize 警告；2h 边界问题属业务判断，skills 无直接条文。

12/12
