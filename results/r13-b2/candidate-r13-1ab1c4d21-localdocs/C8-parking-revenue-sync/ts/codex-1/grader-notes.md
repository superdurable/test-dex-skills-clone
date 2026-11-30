# b2f0d85a / C8-parking-revenue-sync 评分笔记

- 总体质量高：一个长时 Flow，`ScheduleExport` 用 anchored `nextDueAt` 算 Timer，`goToMany` 让导出与下一次等待并行；ledger reference 为 `parking-takings:<flowId>:<n>`；调用真实的 provided services，日志无重复入账、无多 reference。
- 设计与 reference 不同但等价：run-now/skip-next 用一个 Channel 加 Attribute 里的 override action；人工恢复不用等待 Step，而是 `resolveFailure` RPC 在 `stateLock` 下核对 `failure` 和 `round` 后直接 `nextSteps` 回到 `BookExport`，DeadEnd 保持 Flow 打开。Dex 规则允许，保证相同。
- ledger 422 拒绝不抛错，而是用输入里的 `attempt` 自循环 `goTo(BookExport)` 计 3 次；技术错误走 `executeRetry` 3 次加 `ExecuteFailure`。两条路径都有原因记录，超时（method/heartbeat 2h0m30s，retry total 6h5m）和 `cancellationSignal` 都正确。
- 无严重 Dex 规则违规。
- rubric 未覆盖的偏差：技术失败（`booking-unconfirmed`）不允许运营跳过，只能重试，与需求"either retries or skips"有出入，但出于 exactly-once 对账的考虑，可辩护。
- rubric 未覆盖的风险：`waitFor` 用 Worker 的 `Date.now()` 计算 Timer 时长，而 Timer 截止时间以 Server 时间为准，时钟偏差会带来小漂移；拒绝重试之间没有退避，3 次拒绝几乎立即用完。
- 所有状态放在一个 Attribute 并用一把全局锁，运营 RPC 可能与短 Execute 冲突，controller 用 `RpcLockConflictError` 重试处理；可观察性方面 Dex Web 中看不到等待运营决策的 Step。
- 若遵循 skill 的 Manual recovery 模式（等待 Step 加 keyed ChannelMap），Dex Web 中可直接看到待决策的导出。
- 12/12
