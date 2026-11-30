# bb3a5e6a (Go) grader notes

- 整体质量高：每个 meter 一个 Flow（`meter-<id>`），start 输入走 `addConsumption`，后续 reading 由唯一 consumer `awaitNextReading` 取出，`checkLeak` 计数后 `ForceCompleteIfChannelsEmpty` 回退到 consumer。RPC 只校验并 publish。
- Controller 是 start-first（与 skill `patterns.md` "Drain an external Channel" 一致）：`IDReuseAllowIfNotRunning` + 由 reading 派生的 Request ID + `IgnoreError`，AlreadyStarted 时 publish，NotActive/Closing 时重试。与 rubric 的 RPC-first 保证相同。
- 无 Dex 规则违规。`holdStuckReading` 在 WaitFor 写 `status` Attribute，`step.md:26` 允许。
- 额外设计：重试 1 小时后转人工 `RetryStuckReading` Action，按顺序挡住该 meter 的队列，不丢 reading；但 stuck 期间该 meter 的 run 一直开着，这是有意的人工介入取舍，rubric 未覆盖。
- Fake consumption 不去重（符合 `testing.md:16`），reference `meterId/seq` 已传入。
- rubric 未覆盖：start-first 每个 reading 多一次 StartFlow 调用（成本，不影响正确性）。
- 失败项：无。

rubric_passed/rubric_total: 8/8
