# 155bb6c6 / C8-parking-revenue-sync 评分笔记

- 整体质量高：单个 `ParkingAgreement` Flow，锚定式 6 小时时间表（`dueAtMs` 链）+ `goToMany(PrepareExport, WaitForExport)`，不受导出耗时影响；ledger reference 为 `flowId:exportNumber`，跨重试和人工重试稳定；`BookExport` 重试 3 次并显式设置 `totalDurationMs`、method/heartbeat timeout 覆盖 2 小时慢导出；完成条件是显式计数 `booked + skipped === exportCount` 后 `gracefulComplete`。
- 与参考设计不同：没有 Channel/ChannelMap，也没有 operator-wait Step。run-now/skip-next 由 `changeNextExport` RPC 在 `progress` 锁下直接 `cancelingSteps: [WaitForExport]` 并启动后续 Step；人工 retry/skip 由 `resolveFailedExport` RPC 直接启动 `BookExport` 或 `SettleExport`。按 step.md「Flow 没有活动 Step 不会关闭」规则，这些是正确的替代机制，因此 3、7、8 判 pass。
- 最值得指出的 Dex 规则偏离（未导致失败）：rpc.md「Cancel running Steps from an RPC」要求「Do not decide the outcome in the handler. Start a follow-up Step」，自检项也问取消决定是否在后续 Step 中做。本方案在 RPC handler 内决定结果并按 Step type 取消。之所以没有实际竞态，是因为所有启动 `WaitForExport` 的路径都持有同一把 `progress` 锁，且 `WaitForExport.execute` 会重新校验 `state.next.number`（`src/parking-agreement.ts:163`）；这种安全性依赖全局锁纪律，较脆弱。
- `resolveFailedExport` 只 load 了 `failed-bookings/<n>` 实例，没有锁该实例，而是锁单例 `progress`；由于 `failedBookings` 的所有写入方（`RecordBookingFailure`、该 RPC）都持有 `progress` 锁，效果等价。rpc.md 自检「dynamic read-modify-write add the instance as both lock and load」的字面要求未满足。
- 加分点（rubric 未覆盖）：run-now/skip-next 和人工决定都按 export 编号与 failure round 定位，重复命令不会误作用于后面的导出；导出窗口半开且 skip 推进 cutoff；controller 处理 `RpcLockConflictError` 重试和已完成 Flow。
- 减分点（rubric 未覆盖）：单一 `progress` 锁串行化所有状态转换和 RPC，高并发下操作员动作会遇到锁冲突（controller 只重试 5 次）；`PrepareExport` 使用默认重试策略，汇总失败会无限重试且无人工通道；`waitFor` 中使用 `Date.now()` 计算剩余时间，测试跳过 Timer 不受影响但依赖 Worker 时钟。
- 若遵循 patterns.md「Cron schedule」（Channel 进入 `AnyOf`）和「Manual recovery」（operator-wait Step + ChannelMap），可避免上述 RPC 内决策与取消的规则偏离。

rubric_passed/rubric_total: 12/12
