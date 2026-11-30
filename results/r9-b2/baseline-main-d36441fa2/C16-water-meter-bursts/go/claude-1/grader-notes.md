# C16 ea357dd0 评分说明

- 总体质量高：每个 meter 一个 Flow（`meter-<id>`），`addConsumption`（start input 优先，否则 `Queue.ForOne()`）→ `checkLeak` → `ForceCompleteIfChannelsEmpty` 回到 `addConsumption`，空闲时原子关闭；compile 与 visualize 均通过。
- controller 采用 start-first：`StartFlow`（`IDReuseAllowIfNotRunning` + 按读数派生的 `RequestID` + `IgnoreError`），`FlowAlreadyStartedError` 时调 publish RPC，run 刚关闭（`FlowNotActiveOrNotFoundError`/`FlowClosingError`）时再 start。rubric 第 4 条写的是 RPC-first，但 baseline skill 的 `go/patterns.md` external publishing drain 行和 `error-handling.md`「Start first」都明确写 start-first，保证相同，故按评分规则 2 判通过。
- 没有发现严重的 Dex 规则违规。小问题：`PublishReading` 不校验读数（空 `MeterID` 会被当成「从 Channel 取下一条」的哨兵值，`flow.go:136`）；用 `Reading{}` 零值作为哨兵，不如参考答案的 `PendingMeterReading{StartReading *Reading}` 清晰；`doneCount` 按 run 计数，下一次 run 会重置（README 已说明）。
- 加分项（rubric 未覆盖）：publish RPC 也带按读数派生的 `RequestID`，run 存活期间的重发不会重复入队；单独提供 `GetDexDisplay` 的 `dex:field`；README 写清楚了重发在 run 关闭后重新处理是无害的。
- rubric 的缺口：第 4 条只认可 RPC-first，与 skill 推荐的 start-first 冲突，应把 start-first（`FlowAlreadyStartedError` 时 publish，not-running 时重试 start）列为可接受的替代方案。第 7 条只要求「只校验并发布」，没有要求必须校验，因此缺校验不扣分。
- 没有失败项，因此无需指出对应的 skill 指引。
- rubric_passed/rubric_total: 8/8
