# C16-water-meter-bursts / e634464a 评分笔记

- 总体质量高：每个 meter 一个 Flow（`flowID` 由 meter ID 的 sha256 派生），单一 Channel `pendingReadings`，唯一 consumer `RecordConsumption` 用 `ForOne`，第二个 Step `CheckForLeaks` 用 `ForceCompleteIfChannelsEmpty` 加回到 consumer 的 fallback 完成 run；compile 和 visualize 都通过，无诊断。
- controller 采用 start-first：先 `StartFlow`（`IDReuseAllowIfNotRunning` + 稳定 RequestID + `IgnoreError`），`FlowAlreadyStartedError` 时再调用 publish RPC，not-running/closing 时重新 start。rubric 第 4 条写的是 publish-first，但这和 skill 中 "Drain an external Channel" 的 controller 伪代码完全一致，保证相同，判为通过。
- 未发现严重的 Dex 规则违规。RPC 只 publish，不写 Attribute；计数只由 Step 写。
- 小问题（不计分）：consumption 的 reference 是隐式的，通过整个 `Reading` 传给 service，没有显式传 `<meterId>-<seq>` 参数，stub 也忽略它；Flow ID 用 sha256 后操作员在 Dex Web 里不可读；`Done` 是 `int`，但 `dex:field` 写的是 `value-type:json`；重试循环只靠 20s ctx 截止，而 skill 建议"重试几次"。
- 加分项（rubric 未覆盖）：enqueue RPC 设为 transactional，并带稳定 RequestID，同一 run 内的重发直接返回已记录的回复；HTTP 503 加 `Retry-After` 明确表示"未确认"；有一个 burst-during-drain 的集成测试（需要外部 Dex 才会运行）。
- rubric 的遗漏：第 4 条只写了 publish-first，应把 skill 认可的 start-first 也列为可接受的替代方案；第 3 条没有说明 reference 必须作为显式参数传入。
- 所有条目都通过，没有需要对应 skill 指引的失败项。
8/8
