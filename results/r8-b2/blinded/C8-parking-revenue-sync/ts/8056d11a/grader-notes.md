# C8 8056d11a 评分说明

- 整体质量高：一个 `ParkingLedgerSyncFlow` 对应一个协议，`AwaitNextExport` 用 `anyOf(exportNow, skipNext, Timer)` 等待，触发时用 `goToMany(ExportTakings, AwaitNextExport(n+1))` 同时开始导出和下一次等待；采用锚定式时间表（`dueMs` 累加 6h，`waitFor` 只等剩余时间），比参考答案更不漂移。
- 导出拆成 `ExportTakings`（求和）和 `BookInLedger`（记账）两个 Step，各自 3 次重试、`totalDurationMs` 6.5h、`ExecuteFailure` 到 `RecordExportFailure`，用 `context.recoveryError.detail` 记录原因和失败阶段；金额在记账前固定，重试记同一笔。
- 引用 `${flowId}:export-${n}` 稳定；运营决定用按导出号分键的 `ChannelMap`，RPC 在 controller 传入的精确实例锁和加载下检查 `failed` 并改成 `retry-requested`/`skip-requested`，同一次提交里发布，满足每个失败导出最多接受一个决定。
- 最后一次导出用 `FinishSchedule` 的 `gracefulComplete`，跳过最后一次也用 `gracefulComplete`，待决定的失败导出会让协议保持打开。
- 最严重的 Dex 规则问题（轻微）：导出数量的正整数校验只在 `controller.ts:32`，`StartAgreement` 不校验；绕过 controller 用 0 或负数启动时仍会跑一次导出。按 skill 把输入校验放在开始 Step（参考答案的做法）即可避免。
- 其他小问题：`executeMethodTimeoutMs` 恰好 2h，没有给“最长 2 小时”的导出留余量（参考用 2.5h）；`retryFailedExport`/`skipFailedExport` 的锁靠调用方传入，RPC 声明本身不带锁，不经 controller 调用时因未加载实例而拒绝，属于安全失败。
- 评分标准未覆盖的优点：拒绝重复的 run-now/skip 请求（同一锁下检查 Channel 积压）、失败阶段区分、`IdReusePolicy.DISALLOW` 加确定性 `requestId` 的幂等启动。
- 评分标准未覆盖的风险：`exports` AttributeMap 一键多写者（调度 Step、导出 Step、RPC），按流程是串行的，但没有显式锁；第 9 条接受派生计数，因此不扣分。

12/12
