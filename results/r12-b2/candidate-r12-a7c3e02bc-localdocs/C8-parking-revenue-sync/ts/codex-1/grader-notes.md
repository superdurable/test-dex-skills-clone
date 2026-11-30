# 0b05d989 / C8-parking-revenue-sync 评分笔记

- 整体质量高：一个 `ParkingAgreement` Flow 管一个协议，锚定式调度（`nextDueAtMs` 逻辑截止时间），Timer 触发时 `goToMany(TotalTakings, ScheduleExport)`，导出耗时不会让节奏漂移；compile 和 visualize 都通过，`.local/operator-history.json` 显示 run-now、skip、3 次失败、retry、skip-failed 和最终 `gracefulComplete` 端到端都跑通了。
- 设计跟 reference 不同，但都是正确的 Dex 等价设计：run-now/skip-next 合成一个 RPC 加一个 `scheduleWake` Channel，command 在锁下写进 `agreementProgress`，用 `hasTimerFired` 处理 Timer 和消息的竞争；失败处理是一个全局的 `ResolveFailure` 循环，消费的消息里带着具体的 booking，所以不会出现「export 12 的 retry 放行了 export 15」。
- 完成条件是显式计数：`booked+skipped===exportCount` 时发 `finish`，`ResolveFailure` 收到后 `gracefulComplete`，有待决定的失败时不会结束。
- 没有严重的 Dex 规则违规。较小的问题：
  - 决策 RPC 锁的是单例 `agreementProgress`，不是精确的 `pendingFailures` 实例锁（`RPCInvokeOptions` 文档建议锁和 load 选同一个 instance）。所有决策 RPC 共用同一把锁，同样能保证「每个失败 export 只接受一个决定」，但粒度更粗，会和 Step 的 Execute 锁产生冲突；controller 用有限次 backoff 重试处理了冲突。
  - `OpenAgreement.execute` 校验失败时直接 throw，start Step 会按默认策略一直重试（最长 4 小时），而不是干净地失败；controller 在 start 前已经校验过，所以实际影响小。
  - `demoRejectExports` 这个演示开关放在生产的 start 输入里，`TotalTakings` 没有显式的 retry 上限。
- rubric 没覆盖到的好的地方：`TotalTakings` 先把金额冻结，再进入带重试的 booking，保证 retry 时金额不变；用 `round` 参数挡掉过期的决定；RPC 拒绝 `deadline-arrived` 和 `stale-export`；controller 用确定性的 requestId 启动。
- rubric 没覆盖到的风险：requestSchedule 和 resolveFailedExport 两个 RPC 都锁共享的 progress，而 skill 推荐 RPC 只 publish、不锁共享状态；操作员动作频率低，所以这里可以接受。
- 如果按 skill 的 `references/core/rpc.md`（锁和 load 选同一个 AttributeMap 实例）来做，决策 RPC 的锁粒度问题就能避免。

12/12
