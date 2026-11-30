# 2366fe56 / C16-water-meter-bursts 评分笔记

- 总体质量高：每个 meter 一个 `MeterReadingsFlow`（Flow ID `meter-<id>`），单一 Channel `readings` 只由 `addConsumption` 以 `ForOne` 消费，`checkLeak` 用 `ForceCompleteIfChannelsEmpty` 加回到 `addConsumption{}` 的 fallback 关闭 run，compile 与 `dexcli visualize` 均无诊断。
- 控制器 `meter.Ingest`（meter/flow.go:239）用 start-first，与 rubric 写的 publish-first 顺序不同，但它与 skill「Drain an external Channel」的 Controller 伪代码逐条一致：`IDReuseAllowIfNotRunning` + `RequestID start:<ref>` + `IgnoreError`，already-started 时用 `publish:<ref>` 调 RPC，not-active/closing 时再 start，循环有上限并返回 `Unconfirmed`。保障相同，判为通过。
- 没有发现严重的 Dex 规则违规。RPC 只校验和 publish；全部 Attribute 和 Channel 都在 persistence schema 中声明。
- rubric 没覆盖的优点：publish 也带 Request ID，重发在同一 run 内由 Dex 去重；`LastHandledSeq`、`LeakSuspectedCount` 提供了额外的可观测性；README 写明了 done count 按 run 计数，并说明了重发跨 run 时的行为。
- rubric 没覆盖的小问题：一是 start-first 让 burst 中第 2 条及之后的每条 reading 多一次 StartFlow 往返（必然返回 AlreadyStarted），3 百万 meter 规模下开销更大；skill 也允许这种写法，所以不扣分。
- 二是 `ExecuteRetry` 没设上限，只受默认 retry budget 约束。budget 用尽后 Step 失败，排队的 reading 会留在失败的 run 里；下一次 Ingest 用 AllowIfNotRunning 新开 run，这些 reading 不会被处理。rubric 不涉及，仅记录。
- 三是把 `RPCLockConflictError` 也当作重新 start 的信号。`PublishReading` 不声明锁，所以无害，但语义上不准确。
- 没有失败项，不需要指出哪条 skill 指引能避免失败。
- 8/8
