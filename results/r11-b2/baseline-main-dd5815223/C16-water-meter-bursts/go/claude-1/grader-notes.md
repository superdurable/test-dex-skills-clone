# C16-water-meter-bursts / 065fc914 评分笔记

- 总体：质量高，基本照 skill 的 "Drain an external Channel" 模式实现。每个 meter 一个 Flow ID，Queue 只有一个消费者，closing Step 用 `ForceCompleteIfChannelsEmpty` 原子关闭，controller 用 `IDReuseAllowIfNotRunning` + per-reading `RequestID` + `IgnoreError` 先 start，失败再 publish，未确认时返回 `ErrUnconfirmed`。compile 通过。
- rubric 第 4 项写的是"先调用 publish RPC"，本解答是先 start；skill（`references/go/patterns.md:27`、`core/patterns.md:662-673`）规定的就是先 start，两种做法保证相同，判通过。
- 关闭 Step 是 `checkLeak`，不是消费 Step `acceptReading` 本身；fallback 回到唯一消费者，`Queue` 上没有已取出但未执行完的消息，原子性不变，判通过。
- 最严重的 Dex 规则问题（rubric 未覆盖）：`dexcli visualize` 失败。`next()` helper 把 Execute 的决策藏起来（`hidden_dex_decision`，flow.go:182/198）；4 个 Step 都缺 `dex:group`/`dex:explanation`；缺 `GetDexDisplay`/`GetDexSummary`；`parkReading` 只通过 `ProceedToOnExecuteFailure` 可达，被判 unreachable。按 SKILL.md "The graph reads from source"（第 280 行）和 FDG 2.0 directive 规则（第 113 行）写，就能避免。本题不是 product route，所以只算次要问题。
- rubric 未覆盖的设计取舍：`AddConsumption` 重试 4h 后转到 `parkReading`，只把 `FailedCount` 加 1 后继续。这条读数就不会再记入用量，与"每条读数都必须记入"有冲突。README 写明了这个假设，但没有补偿或重放路径。
- rubric 未覆盖的小问题：controller 不校验 start 输入。`MeterID` 为空的 start 会让 `acceptReading` 一直等 `Queue`，run 不会结束。服务替身没有按真实调用设置 heartbeat timeout（SKILL "Silent calls need a higher heartbeat timeout"）。
- 好的一面（rubric 未覆盖）：`SubmitReading` 设为 transactional 并带 per-reading `RequestID`，run 仍在运行时的重发不会重复发布。`GetProgress` 只读，额外给出 queued/failed。
- 8/8
