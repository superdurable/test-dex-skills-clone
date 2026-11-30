# C16 0a2ff796 评分笔记

- 总体质量高：每个 meter 一个 Flow（`meter_flow_id` 用 sha256 派生），`READINGS` Channel 只由 `AddConsumption` 用 `for_one()` 消费，`CheckForLeaks` 用 `force_complete_if_channels_empty` 回到 `AddConsumption`，安静的 meter 不留任何运行中的 run。
- Controller 采用 start-first：`ALLOW_IF_NOT_RUNNING` + `request_id=start:<seq>` + `ignore_already_started=True`，`FlowAlreadyStartedError` 时改调 RPC（带 `enqueue:<seq>` request ID），关闭竞态（not active / closing）时重新 start。rubric 写的是 RPC-first，但 skill 的 external-publishing 参考 controller 就是 start-first，保证相同，判 pass。
- 只对幂等调用（带固定 request ID 的 start 和 RPC）重试 UNAVAILABLE/DEADLINE_EXCEEDED，符合 error-handling 规则；15 秒超时后返回"未确认，可重发"，没有吞掉错误。
- 最严重的 Dex 规则问题（轻微，rubric 未覆盖）：`MeterController` 用进程内 per-meter `asyncio.Lock`（controller.py:43-49）串行化 start/RPC。skill 的 Root Flow admission 规则明确写"不要加 lock 来去重或串行化 start"；Dex 自身的 Flow ID + request ID + reuse policy 已经处理竞态。这个锁还要求网关把同一 meter 路由到同一个 controller 实例（README 中声明），多实例部署下不成立，且限制吞吐。
- 次要：Flow ID 使用 sha256 哈希，运维人员无法直接从 meter ID 读出 Flow ID（需调用 `meter_flow_id`），可读性差于 `meter-<meterId>`。
- rubric 未覆盖的优点：start 时用 `with_attribute(COMPLETED, 0)` 初始化计数；RPC 校验 reading 属于本 Flow；附带了覆盖关闭竞态、丢失回复、并发 burst 的 verify.py。
- 若遵循 `dex-app-builder/references/core/patterns.md#root-flow-admission`（不加 lock 串行化 start），可避免上述 lock 问题。

rubric: 8/8
