# C16 run 48694869 评分笔记

- 整体质量：高。每个 meter 一个 Flow（Flow ID = meter_id），`ReceiveReading` 用 `READINGS.for_one()` 单一消费，`AddConsumption` -> `CheckLeak` 两个 Step 依次调服务，`CheckLeak` 用 `force_complete_if_channels_empty` 原子收尾并回到 `ReceiveReading`，安静的 meter 不留任何运行中的 run、Timer 或 Step。
- controller 采用 start-first 而非 rubric 写的 publish-first：先 `start_flow`（`ALLOW_IF_NOT_RUNNING` + 由 reading 派生的 request_id + `ignore_already_started`），`FlowAlreadyStartedError` 时发布到当前 run，`FlowNotActiveOrNotFoundError` 时回到 start，有界重试并在失败时抛错。经 SDK `StartFlowOptions` 文档核对：不同 request ID 仍抛 `FlowAlreadyStartedError`，所以不会把别的 reading 的 run 误报为“已接受”。保证与参考等价，按评分规则第 2 条判通过。
- 最严重的 Dex 规则问题：无。
- 次要问题（rubric 未覆盖）：start-first 让 burst 中每条 reading 都多一次 start 调用（成本高于 publish-first，但正确）；`Controller.progress` 在 run 关闭后返回 None，注释写“no run has ever existed”不准确，关闭后读 `done-count` 要走 `get_attributes`；`EMPTY` 用 `sequence=-1` 作哨兵，而不是参考里的可选 start reading 类型，可读性稍差但正确。
- 加分点（rubric 未覆盖）：publish RPC 也带由 reading 派生的 request_id，run 内重复发送不会重复入队；README 写清了顺序假设和重复处理。
- 失败项：无，因此不需要额外的 skill 指引。

8/8
