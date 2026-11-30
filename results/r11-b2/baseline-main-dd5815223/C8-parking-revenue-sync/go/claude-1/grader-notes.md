# C8 f479ec03 评分说明

- 总体：质量高。一个 `LedgerSyncFlow` 每个 agreement，`AnyOf(Timer(6h), TriggerNow, SkipNext)` + `GoToMany` 保持节奏；`bookExport` 有 3 次重试、显式 `TotalDuration`=7h、`ExecuteFailure` 路由到 `recordExportFailure` 记录原因；按 export 编号 keyed 的 ChannelMap；locking RPC 在同一 commit 里检查并 claim 决定；计数写入分到独立的 `recordBooking`，避免锁跨 2 小时的 export。compile 和 visualize 都通过。
- 最严重问题：没有真正违反 Dex 规则的地方。小问题：`ExecuteMethodTimeout` 恰好等于 2h（`flow.go:339`），业务上"最多 2 小时"的 export 正好落在边界，没有余量（reference 用 2.5h）。
- 设计差异（判为通过）：retry/skip 用一个 keyed ChannelMap、消息带 `Retry bool`，而不是两个 ChannelMap 的 `AnyOf`，语义等价；单次决定用整个 `sync-progress` Attribute 锁 + `DecisionRequested` 字段，而不是 AttributeMap 单实例锁，粒度更粗，但保证相同。
- 粒度代价：所有状态在一个 Attribute 里，所有写者共用一把锁，决定 RPC 会和 schedule Step 的 Execute 撞锁；controller 用 10 次 x 200ms 重试 `RPCLockConflictError` 兜底（`controller.go:86-101`），在长时间撞锁时可能失败。rubric 没覆盖这一点。
- visualize 有一个 `lock_requirement_not_declared` warning；SDK v1.45.16 确实没有 `WritesRequireLock`，README 已说明，所有写者实际共用同一把锁。
- rubric 没覆盖的好处：takings 窗口 (From, To] 存在 `bookExport` 的 input 里，所以每次重试金额相同；run-now/skip-next 在 schedule 结束后会被拒绝；StartFlow 用 RequestID + IDReuseDisallow。
- rubric 没覆盖的不足：`awaitNextExport` 用 `time.Now()` 作为窗口 cutoff（`flow.go:313`），skill `go/primitives.md` 建议身份类值不用 wall clock；这里只影响窗口边界，不影响 reference，可以接受。客户端 RPC 调用没有设置 `RequestID`，调用方超时后重试 export-now 可能重复生效。
- 如果遵循 skill 的 Manual recovery 一节（timeout 留出余量）和 Primitives 里的 AttributeMap 单实例锁写法，可以避免上面两个小问题。

12/12
