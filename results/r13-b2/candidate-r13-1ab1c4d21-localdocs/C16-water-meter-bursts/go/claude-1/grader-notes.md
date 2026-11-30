# C16 / 60fe8447 评分笔记

- 总体：设计正确。每个 meter 一个 Flow（`meter-<id>`），单一消费者 `nextReading` 用 `ForOne` 按序取 reading，`addToConsumptionRecord` 和 `checkForLeak` 两个 Step 在 Execute 里调真实服务，最后用 `ForceCompleteIfChannelsEmpty` 原子结束并回退到 `nextReading`。服务日志无重复生效。
- controller 用 start-first：`IDReuseAllowIfNotRunning` + 由 reading 派生的 RequestID + `IgnoreError`，AlreadyStarted 时调 `SubmitReading`，not-active/closing 时重试 start。与 rubric 的 publish-first 不同，但保证相同，且符合 skill 的 Root Flow admission，判通过。
- 最严重的 Dex 规则问题：`dexcli visualize` 失败（12 个 error）。`dex:group Readings` 没用 `name:value` 形式（flow.go:175/222/236）；`checkForLeak` 和 `nextReading` 的结束决策藏在 helper `drainOrContinue` 里（`hidden_dex_decision`，flow.go:243）；Flow 缺 `GetDexDisplay`/`GetDexSummary`。按 `dex-app-builder/references/fdg-authoring.md`（directive 格式、两个 view RPC、"Return Dex decisions directly from Step methods"）和 `core/cli.md`（directive 错误是阻塞错误）就能避免。
- rubric 没覆盖的：visualize/FDG 合规不计分，这次是主要缺陷；`InProgress`、`LeaksSuspected` 是多余但无害的 Attribute；`HandledSequences` 只在单个 run 内有效，跨 run 的重发靠消费服务的 reference 去重（rubric 允许）。
- 次要：`SubmitReading` 标成 `IsTransactional` 的理由注释（关闭后仍返回已记录的 reply）未经验证；controller 在 StartFlow 返回其他错误（如 closing）时直接回 503 让 gateway 重发，不丢数据但不是最优。
- 8/8
