# 6e858d11 / C8-parking-revenue-sync 评分备注

- 整体质量高：一个 `SyncAgreementFlow` 对应一份协议，`awaitNextExport` 用 `AnyOf(OperatorCommands.ForOne(), Timer(6h))`，到点用 `GoToMany(bookExport, awaitNextExport)` 保证慢 export 不推迟节奏；reference 由 Flow ID + export 序号组成；重试 3 次、`TotalDuration` 7h、`ExecuteFailure` 路由记录原因；`ResolveFailedExport` 用 exact AttributeMap instance lock + load 做 check-and-claim，按 export 序号走 ChannelMap。compile 和 visualize 都通过。
- 机制差异（判为等价）：run-now/skip 合用一个 Channel 加 `Kind` 字段，retry/skip 合用一个 ChannelMap 加 `Decision` 字段；`Outstanding` 计数处理 Timer 与已排队命令同时就绪的情况（AnyOf 先选 Timer、不消费 Channel，所以不会丢命令）。
- 最需要注意的 Dex 规则问题（不影响正确性）：AttributeMap `exports` 被 4 个 Step 和一个 RPC 写入，却没有声明 `dex.WritesRequireLock()`/`WritesRequireAttributeLock`，dexcli 报 `lock_requirement_not_declared` warning。按当前流程同一 key 不会并发写，但约束只靠业务时序，没有被声明。
- 非最后一个 export 也返回 `GracefulComplete`（flow.go:213），第一个 export 成功后完成请求就一直生效；因为每次移动都在同一 commit 启动下一个 Step，不会提前关闭，但意图不如 `DeadEnd` 清楚，skill `step.md` 的 GracefulComplete/DeadEnd 表格建议只在最后一个分支请求完成。
- 业务上的取舍：operator 跳过的失败 export 的金额被放弃，不并入下一次（README 已说明）；`bookExport` method timeout 正好 2h，"最多 2 小时"的 export 处于边界，参考答案用 2.5h 更稳。
- rubric 没覆盖的：start 用固定 RequestID + `AlreadyStarted.IgnoreError` 保证幂等；`HeartbeatTimeout` 显式加长（默认 1 分钟会误判慢 export）是好的；没设 Flow timeout（90 天的协议可接受）；`GetDexSummary`/`GetDexDisplay` 为空。
- 若遵循 skill 中 AttributeMap 写锁声明（`WritesRequireLock`）的指引，可消除唯一的 visualize warning。
- rubric_passed/rubric_total: 12/12
