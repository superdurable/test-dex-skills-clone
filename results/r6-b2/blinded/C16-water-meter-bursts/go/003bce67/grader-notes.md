# C16 评分笔记 (003bce67)

- 整体质量：高。每个 meter 一个 Flow（`meter-<sha256(meterID)>`），单一 Channel `readings` 由唯一 Step `handleReading` 用 `ForOne` 消费，`ForceCompleteIfChannelsEmpty` 加回到自身的 fallback 关闭空闲 run，compile 和 visualize 都通过且无诊断。
- 最严重的 Dex 规则问题：无实质违规。
- controller 用 start-first 而非 rubric 写的 RPC-first：先 `StartFlow`（`IDReuseAllowIfNotRunning` + `RequestID start:<seq>` + `IgnoreError`），`FlowAlreadyStartedError` 时再 `PublishReading`，not-active/closing 时循环重试，最多 10 轮。SDK v1.45.16 `options.go:535` 说明 `IgnoreError` 只对匹配的 request ID 生效，所以活跃 run 时不会误把 reading 吞掉，保证与参考等价，判为通过。代价是 burst 中每条 reading 多一次失败的 start 调用。
- rubric 未覆盖的弱点：`AddConsumption(ctx, Reading)` 没有显式构造 `<meterId>-<seq>` reference，只靠 Reading 里带的 `MeterID`/`Sequence`，fixed stub 也不演示去重；严格看第 3、5 项是边缘通过。
- 其他小问题：Attribute 名 `completed` 偏泛，`readings-done` 一类更精确；`dex:field value-type:json` 用于 int 计数不够精确；request ID 只含 sequence（依赖按 Flow ID 作用域，可接受）。
- 优点：README 写清了 gateway 串行假设、幂等前提、failed run 需要人工恢复；RPC 只校验和 publish，计数只由 Step 写。
- 对应 skill 指引：Root Flow admission（patterns.md#root-flow-admission）的 RPC-first 顺序可省去多余的 start；外部调用幂等 reference 的指引若严格遵循，会显式传 reference 字符串。

rubric_passed/rubric_total: 8/8
