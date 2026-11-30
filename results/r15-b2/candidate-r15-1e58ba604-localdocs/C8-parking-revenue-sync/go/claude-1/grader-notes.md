# 364ee9f6 / C8-parking-revenue-sync 评分笔记

- 整体质量高：一个长跑 Flow 管一个协议；`awaitExportDue` 用锚定时间的 Timer 加 `AnyOf(Timer, ExportNow, SkipNext)`，`GoToMany(bookExport(n), awaitExportDue(n+1))` 保证慢导出不拖节奏；ledger reference 为 `<FlowID>-export-<n>`；`bookExport` 设 3 次重试、12h 总时长、3h method/heartbeat timeout，`ExecuteFailure` 转到 `recordExportFailure` 记录原因，再进入按导出号键控的 ChannelMap 等待。
- 运营决策 RPC（`RetryFailedExport`/`SkipFailedExport`）在 `export-status/<n>` 实例锁和 load 下检查 `failed` 状态、改成 `decided` 并在同一 commit 发布，避免重复决策和遗留消息；controller 通过 `DecisionOptions(n)` 传入锁。
- 服务日志：未出现同一业务键重复 applied 或多个 reference；export 2 三次被拒后经运营 retry 成功，后续 export 3、4 照常进行。
- 最严重的 Dex 规则问题（rubric 不计分）：`dexcli visualize` 失败，Flow 未定义 `GetDexDisplay` / `GetDexSummary`（`v2_view_rpc` error）；skill `dex-app-builder/references/dex-web-v2.md` 要求用 FDG 2.0 analyzer 校验每个 Flow，`fdg-authoring.md` 给出了修法。
- 另有 `lock_requirement_not_declared` warning：`export-status` 由多个 Step 和 RPC 写入且未声明锁要求。按当前设计同一实例的写入是串行的（RPC 只在 `failed` 状态写，Step 写在消息消费之后），不构成竞态，但没有用 `WritesRequireAttributeLock` 让 Worker 强制检查。
- 设计取舍：每个分支都以 `GracefulComplete` 结束，而不是普通分支 `DeadEnd`、最后一个才 `GracefulComplete`。因为调度分支在最后一次前始终有活跃 Step，行为等价；但完成请求会很早就存在，可读性略差。
- `awaitExportDue.WaitFor` 用 Worker 时钟 `time.Until(due)` 计算 Timer 时长，Timer 截止时间按 Server 时间计算，时钟偏差会带来小误差，可接受。
- rubric 未覆盖的点：skip 失败导出后 `ExportRecord` 被整体覆盖，失败次数与原因不保留；retry 时也重置为 `in-progress`，丢掉 `Failures` 计数（不影响业务正确性）。
- 遵循 skill 中 "Validate every Flow with the FDG 2.0 analyzer" 就能避免 visualize 失败。

rubric_passed/rubric_total: 12/12
