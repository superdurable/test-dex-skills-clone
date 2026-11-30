# cfc3762a / C8-parking-revenue-sync 评分笔记

- 总体质量高：单个长运行 `ParkingSyncFlow`，`AwaitNextExport` 用 `Wait.anyOf(Timer 6h, export-now, skip-next)`，Timer 触发后 `goToMany(BookExport, AwaitNextExport)` 同时开启导出和下一次等待，节奏不受导出耗时影响。compile 与 visualize 均通过。
- 精确一次记账：reference 为 `${flowId}:export:${seq}`，导出窗口 (`fromIso`/`toIso`) 在调度 Step 里确定并作为 Step input 提交，重试与人工重试复用同一窗口和 reference。
- 人工恢复：`executeRetry` 3 次、`totalDurationMs` = 3×3h+10m 显式覆盖三次慢尝试；`ExecuteFailure.proceedTo(RecordExportFailure)` 记录 seq 和 `recoveryError.detail`；决策走按 seq 分键的 `ChannelMap`，RPC 在 `lockAttributes: [ledger.lock()]` 下检查未决并同一 commit 认领，第二个决策被拒绝。
- 收尾：最后一次导出（或跳过最后一次、或跳过/补记最后一次失败）返回 `gracefulComplete`，等待未决的人工分支结束后才完成，未用 `ForceComplete`。
- 最严重的 Dex 规则问题：无明显违规。次要点：`ledger` 是一个整体 Attribute，所有 Step 和决策 RPC 共用一把锁，粒度偏粗，RPC 会更频繁遇到 `RpcLockConflictError`（controller 已做有限重试）；rubric 接受这种等价保证。
- 次要点：`exportNow`/`skipNextExport` 的 `hasSlotLeft` 检查读的是未加锁快照（rubric 明确不计分）；未设置 Flow timeout（skill 建议"不能永远等待的 Flow 设 Flow timeout"，但本案业务上等待人工决策可无限期，可接受）。
- rubric 未覆盖的优点：skip-next 时把该窗口的收入并入下一窗口（`windowStart` 不前移），避免漏记收入；controller 用 `requestId` + `IdReusePolicy.DISALLOW` 区分重复启动和冲突启动；`verify.ts` 端到端校验了"恰好 3 次尝试"和"失败未决时 Flow 保持 running"。
- 对应 skill 指引：本次各项均已符合 `dex-app-builder` 中 durable Timer、`totalDurationMs` 按慢尝试计算（typescript/primitives.md:209）、RPC 锁内检查并认领、GracefulComplete 语义（core/step.md:84-90）等规则，无失败项需追溯。

rubric_passed/rubric_total: 12/12
