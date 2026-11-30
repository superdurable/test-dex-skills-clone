# C8 cf52620f 评分备注

- 总体质量高：一个 Flow 对应一份协议，`waitForNextExport` 用 `AnyOf(ExportNow, SkipNext, Timer(6h))`，`GoToMany` 让慢导出不拖动节奏；引用 `<flowId>/export-<n>` 稳定；重试 3 次且 `TotalDuration` 显式设为 7h；`ExecuteFailure` 路由记录原因到 `failed-exports`；最后一次用 `GracefulComplete`，各种结束路径都覆盖。
- 最严重的 Dex 规则问题：`DecideFailedExport`（`ledgersync/flow.go:123-126,427-453`）只设了 `IsTransactional` 和整张 map 的 load，没有对 `failed-exports/<n>` 加锁。transactional 模式仍读快照，`rec.Decision == ""` 的检查不能排除并发的 retry 与 skip 同时被接受，多出的消息会在该导出下次失败时被 `awaitFailedExportDecision` 直接消费。`dexcli visualize` 的 `lock_requirement_not_declared` 警告也指向这里。
- 相关小问题：`awaitFailedExportDecision.Execute` 无锁删除同一 map 条目，与 RPC 的写也可能交错；`ExecuteMethodTimeout` 恰好等于 2h，正好跑满 2 小时的导出会被判超时（参考答案用 2.5h）。
- rubric 未覆盖的好处：takings 窗口固定在 Step 输入里，重试金额不变；跳过的导出不推进窗口，钱并入下一次；`PendingCommand` 防止重复排队 run-now/skip；controller 用稳定 RequestID 启动。
- rubric 未覆盖的瑕疵：`waitForNextExport.Execute` 用 `time.Now()` 作为窗口截止（结果写入下一 Step 输入，可接受）；状态里已决定但未被 Flow 处理的失败导出仍会列出（带 `Decision` 字段）。
- 能避免第 8 项失败的 skill 指引：`dex-app-builder/references/core/rpc.md` 第 32 行“transactional mode does not prevent that. Only a shared Attribute lock excludes...”，以及 attribute.md“A load ... does not lock”；应在 controller 侧用 `RPCInvokeOptions.LockAttributeMapInstances` + `LoadAttributeMapInstances` 锁住 `failed-exports/<n>`，并让 Step 侧写该条目时持同一锁。

rubric_passed/rubric_total: 11/12
