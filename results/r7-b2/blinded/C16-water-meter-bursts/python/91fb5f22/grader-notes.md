# C16 run 91fb5f22 评分笔记

- 整体质量高：每个 meter 一个 `MeterReadingFlow`（Flow ID = meter ID），`ReceiveReading` 用 `READINGS.for_one()` 作为唯一消费者，`AddConsumption` -> `CheckLeak` 两个 Step 在 Execute 中依次调用服务，`CheckLeak` 用 `force_complete_if_channels_empty` 原子关闭，fallback 回到 `ReceiveReading`。compile 和 visualize 均通过。
- controller 采用 start-first（`controller.py:35-59`），与 rubric 写的 publish-first 不同，但正是 skills `python/patterns.md` external drain 一行给出的做法：`ALLOW_IF_NOT_RUNNING` + 每条 reading 的 `request_id` + `ignore_already_started=True`，AlreadyStarted 时 publish，运行已关闭时重新 start，循环有上限且失败时抛错。保证相同，按规则 2 判通过。
- 重复 reading：consumption reference `meter_id:sequence` 保证无重复效果；start/publish 都带稳定 request ID，额外减少重复入队。
- RPC `publish_reading` 只 publish，不写 Attribute；所有 Attribute 和 Channel 都在 PersistenceSchema 中声明。
- 未发现 Dex 规则违规。小瑕疵（rubric 未覆盖）：RPC 没有做任何输入校验；`heartbeat_timeout`（40s）大于 `execute_method_timeout`（30s）且 Step 不发 heartbeat，设置无实际作用；`ParkFailedReading` 在服务连续失败后跳过后续调用（含 leak 检查），README 已说明需人工跟进。
- rubric 遗漏（正面）：方案加了有界重试和失败停放 Step，避免一条坏 reading 卡住整个 meter；`read_progress` 用 Client Attribute 读，运行关闭后仍可读。
- 无失败项，无需追溯 skill 指引。

8/8
