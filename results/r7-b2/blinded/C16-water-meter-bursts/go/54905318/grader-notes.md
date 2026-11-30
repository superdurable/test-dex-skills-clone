# C16 run 54905318 评分说明

- 整体质量：较高。Go 解答完全按 skill 的 Drain an external Channel 模式：每个 meter 一个 Flow（`meter-<id>`），RPC 只校验并 publish，`addConsumption` 唯一消费 `readings`，`checkLeak` 用 `ForceCompleteIfChannelsEmpty` 加 fallback 收尾；compile 和 visualize 都通过。
- Controller 用 start-first（`StartFlow` + 每条 reading 的 RequestID + `IgnoreError` + `IDReuseAllowIfNotRunning`，AlreadyStarted 时带 RequestID publish，not-active/closing 时重新 start）。这和 skill 伪代码一致，与 rubric 写的 publish-first 保证相同，判 pass。
- 最严重的问题（item 5 fail）：`flow.go:215` 用 `reading.Sequence <= last` 跳过"重复"。如果某条 reading 第一次发送没被接受（controller 返回错误或 `ErrUnconfirmed`），而更大的 sequence 先被处理，这条 reading 重发时就会被跳过，永远不会写进 consumption record，leak check 也不会做。consumption service 本身已经按 meterID+sequence 忽略重复，这个跳过既多余又会丢数据。README 把"sequence 按到达顺序递增"写成假设，但需求里的重发行为本身就会违反这个假设。
- 遵循 skill 就能避免：skill 写的是 "messages handled in the order their publications commit. An external business order needs its own ordering mechanism."，也就是不要拿业务 sequence 推断到达顺序；而且 consumption 的 reference 已经保证幂等，不需要另外按 sequence 去重。
- Rubric 没覆盖的优点：publish RPC 设为 `IsTransactional` 并带 RequestID，同一 run 内的重发直接返回已记录的 reply；循环最多 8 轮，超过后返回 `ErrUnconfirmed`；demo 通过 `DescribeFlow` 确认 meter 安静后没有 run 在运行。
- Rubric 没覆盖的小问题：start reading 没有像 RPC 那样校验 MeterID（MeterID 为空时 Step 会把它当成"去 Channel 取下一条"）；`checkLeakInput` 上的注释还写着旧名字 `readingInput`，已过时；`last-handled-sequence` 只在本 run 内有效，跨 run 依赖 consumption service 去重（README 已说明）。
- 7/8
