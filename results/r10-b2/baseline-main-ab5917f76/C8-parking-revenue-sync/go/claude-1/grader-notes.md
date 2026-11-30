# C8-parking-revenue-sync / 5349ac46 评分笔记

- 整体质量高：一个 `ParkingSyncAgreement` Flow，`awaitNextExport` 用 `AnyOf(Timer(6h), TriggerNow.ForOne(), SkipNext.ForOne())`，触发后 `GoToMany` 同时开始 `bookExport` 和下一次等待，节奏不受慢 export 影响；最后一次用 `GracefulComplete`，等所有 operator 分支结束。
- 精确一次：reference 为 `<flowID>/export-n`，在 `bookExport.Execute` 里调用 ledger；retry 策略 3 次、`TotalDuration` 7h 足够覆盖 3 次 2 小时 attempt；`ExecuteFailure` 进入 `recordExportFailure`，用 `RecoveryError().Detail` 记录原因。
- 人工恢复：`FailedExportDecisions` ChannelMap 按 export 编号分队列；`ResolveFailedExport` 在调用时传入 exact AttributeMap instance lock + load，检查 `failed` 并在同一 commit 改成 `retry-requested`/`skip-requested`，防止重复决定。
- 没有发现严重的 Dex 规则违反。
- 小问题（rubric 未覆盖）：`dexcli visualize` 报 `lock_requirement_not_declared`（`export-records` 被多个 Step 和 RPC 写）；分析后看，Step 都是对不同 instance 的盲写，只有 RPC 做 read-modify-write 且持有 instance lock，没有实际 lost update，但没有声明 `WritesRequireAttributeLock` 来让工具能证明。
- 小问题：`GetAgreementStatus` 把 `skip-requested` 仍算作 "waiting for decision"（agreement.go:398），在 operator 已决定、Step 尚未处理的短暂窗口里显示不准确。
- 小问题：`ExecuteMethodTimeout` 正好 2h，等于业务上限，没有余量，刚好 2 小时的 export 可能被判超时（之后 retry 仍用同一 reference，不会重复记账）。
- 小问题：`admitRequest` 在 RPC 中锁 `NextExport` 而写它的 Step 未加锁；最后一次等待触发时可能留下一条无人消费的 run-now/skip 消息（rubric 明确不计分）。
- 优点（rubric 未覆盖）：skip 时 takings 窗口并入下一次真实 export（`LastExportAt` 保留），业务上合理；启动用 RequestID + `IDReuseDisallow` 防止重复启动。
- 若遵循 skills `core/attribute.md` 关于 lock 声明的检查项（每个写同一 Attribute 的 writer 声明一致的 lock 要求），可消除 visualize 警告。

12/12
