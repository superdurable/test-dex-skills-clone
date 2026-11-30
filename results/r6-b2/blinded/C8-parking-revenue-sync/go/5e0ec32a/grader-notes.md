# 5e0ec32a / C8-parking-revenue-sync 评分笔记

- 总体质量：设计正确、紧凑。单个长跑 `AgreementFlow`，锚定式 deadline（`FlowStartedAt + 6h`，之后 `Deadline + 6h`）避免导出耗时造成漂移；`GoToMany(bookExport, awaitExport)` 并行；`finishSchedule` 用 `GracefulComplete` 等所有分支（含待决策的失败导出）结束；编译与 `dexcli visualize` 均通过。
- 与参考答案的差异（均判为等价）：run-now/skip 合并为一个带 `Skip` 字段的 Channel；retry/skip 合并为一个按导出号 keyed 的 ChannelMap，值为 `retry|skip`；决策 RPC 用整个 `agreement-state` 单例 Attribute 的锁 + 状态检查 + 同 commit 内 Publish，保证每个失败导出只接受一个决策。
- 最严重的 Dex 问题（未扣分）：所有 Step 的 Execute 和决策 RPC 共用一个粗粒度 `state` 锁（flow.go:54,103-105），Step 持锁时操作员 RPC 会得到 `*dex.RPCLockConflictError`，而 controller（main.go:114,120）直接返回错误、不做有界重试，违背 skills `go/error-handling.md` 的指引。
- 其他小问题：`bookExport` 的 `ExecuteMethodTimeout` 正好等于需求中的最长 2h（flow.go:196），没有余量，恰好 2 小时的导出会超时（同一 reference 重试，不会重复记账）；start 时额外限制 count ≤ 1000，是需求里没有的上限（README 说明了理由）；`ScheduleExport` 用 RPC 处的 `time.Now()` 作为节奏重启时刻，符合 skills "读时间来计算 schedule 可以"。
- rubric 未覆盖的点：共享锁导致的 RPC 冲突与重试处理；ExecuteMethodTimeout 相对单次导出时长的余量；人为加的 count 上限。
- 对应 skills 指引：`go/error-handling.md`（`*dex.RPCLockConflictError` 应有界重试），以及 `go/primitives.md` 中按 instance 加锁的示例（`InvokeRPCWithOptions` + `LockAttributeMap`），用 AttributeMap 按导出号细粒度加锁可避免粗锁冲突。

12/12
