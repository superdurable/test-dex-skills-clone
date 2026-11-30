# 46121399 C8-parking-revenue-sync 评分笔记

- 整体质量高：一个 `ParkingSyncFlow` 对应一个 agreement，`GoToMany(runExport, scheduleExport(n+1))` 保持 6 小时节奏，reference 用 `<agreementId>/export-<n>`，services log 里没有重复 apply，也没有一个 business key 用多个 reference 的情况（12 applied / 12 rejected）。
- 人工恢复做得完整：retry 3 次，TotalDuration 24h，method/heartbeat timeout 3h，`ExecuteFailure` 先到 `recordFailedExport` 记录 `RecoveryError().Detail`；决策 RPC 在调用时对 `failed-exports/<n>` 加 exact instance lock 并 load，同一个 commit 里检查、标记 `Decided`、publish，所以同一次失败只接受一个决策。
- 最严重的 Dex 规则问题：Flow 没有定义 `GetDexDisplay`/`GetDexSummary`，`dexcli visualize` 报 2 个 `v2_view_rpc` error，objective visualize 记为 fail（rubric 不评这一项）。按 skill `fdg-authoring.md`「two view RPCs」那一节写，就能避免。
- `scheduleExport` 先把 `dex.MovementOf(...)` 存进变量 `work`，再传给 `GoToMany`，analyzer 跟踪不到，于是报了 4 个 `unreachable_step` warning，Flow Definition Graph 断开了；把 movement 直接写在 `GoToMany`/`GoTo` 里就不会这样。
- `agreement-state` 和 `failed-exports` 没有声明 `dex.WritesRequireLock()`，所以有 2 个 `lock_requirement_not_declared` warning；实际所有写 State 的地方都加了 `LockAttribute(State)`，不构成竞态。
- rubric 没覆盖、偏弱的地方：export count 是否为正只在 controller 的 `App.StartAgreement` 里检查（app.go:70），Flow 本身没有校验；如果从别的 Client 用 Total=0 启动，仍会跑 1 次 export。按 cron 模式在 start Step 里校验更稳。
- run-now 和 skip-next 共用一个 Channel，值是命令字符串，还用 `PendingCommands` 计数挡住超出总数的命令，和两个 Channel 等价。有一个窄竞态：最后一次 Timer 已经触发、Execute 还没跑时，命令仍可能被接受并留在 Channel 里；这属于「最后一次 export 开始后的 run-now/skip」，rubric 不评分。
- `GetAgreement` 会把已经决策、但还没被 `awaitOperatorDecision` 删除的条目也列为 waiting（带 `decided` 字段），展示上有轻微的滞后。
- Go 的 HTTP 调用通过 `req.WithContext(ctx)` 遵守 attempt 的 cancellation，不需要另加 client timeout。

rubric_passed/rubric_total: 12/12
