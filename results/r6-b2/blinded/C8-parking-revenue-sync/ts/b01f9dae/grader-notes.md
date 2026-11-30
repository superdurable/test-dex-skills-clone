# C8-parking-revenue-sync / b01f9dae 评分说明

- 整体质量高：一个 Flow 对应一个协议，`ScheduleExport` 用 `goToMany(RunExport, ScheduleExport)` 防止漂移，并按 `dueAtMs` 锚定节奏；run-now 和 skip-next 是两个 Channel，放在 `AnyOf` 里，6h Timer 没有为测试缩短。
- 人工恢复写得完整：retry 3 次，`totalDurationMs` 和 heartbeat 都按 2.5h 一次的慢导出设置；`RecordExportFailure` 记录 `recoveryError.detail`；`ChannelMap` 按 slot 区分导出；决策 RPC 在 AttributeMap instance 的 lock + load 下完成检查、删除和发布，每次失败只接受一个决策。
- 最严重的 Dex 规则问题（第 1 项失败）：导出次数只在 controller 里校验（`src/controller.ts:56`），`StartAgreement` 不校验输入（`src/flow.ts:89`）。从 Dex Web 或其他 Client 启动时，`totalExports=0` 仍会导出一次；`NaN` 会让 `booked+skipped >= total` 永远不成立，Flow 永远不结束。skill 的 Cron schedule 配方要求 `ValidateSchedule.execute` 在 Flow 内校验正数，否则 `forceFail`。
- 完成方式：没有让最后一次导出 `GracefulComplete`，而是由单写者 `CountResolvedExports` 汇总 `export-resolutions` Channel，计数满了才 `gracefulComplete`。这属于 rubric 允许的“显式计数”，同时避免了计数锁竞争，设计合理。
- rubric 没考察到的优点：skip-next 时不导出的时段并入下一次导出的窗口（`lastExportMs` 沿用）；启动用了 `requestId` 和 `IdReusePolicy.DISALLOW`，可以安全重复调用；verify 脚本通过 `skipTimer` 做了端到端验证。
- rubric 没考察到的小问题：`ScheduleExport.waitFor` 和 `execute` 用 `Date.now()` 计算 Timer 时长和窗口边界（每个 Step 只执行一次，可以接受）；完成计数会稍有滞后，因为 `CountResolvedExports` 是异步汇总的；export-now 和 skip-next 同时到达时，`AnyOf` 可能把两个都消费掉，按 export-now 处理，skip 请求丢失。
- 如果遵循 skill `references/core/patterns.md` 的 "Cron schedule" 配方（在开始 Step 校验正数和次数，否则 `forceFail`），第 1 项就能通过。

rubric_passed/rubric_total: 11/12
