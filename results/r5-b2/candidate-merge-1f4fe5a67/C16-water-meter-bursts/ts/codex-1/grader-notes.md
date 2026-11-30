# 31cd2f02 (TypeScript) grader notes

- 整体质量好且精简：单个 `HandleReading`（`Reading | null` 输入，null 时等 `readings.forOne()`），Execute 内两次调用并计数 `done`，`forceCompleteIfChannelsEmpty` 回到自己，与参考设计一致。RPC 只校验并 publish。
- Controller 是 start-first：`ALLOW_IF_NOT_RUNNING` + requestId 取 hash(meterId, sequence) + `ignoreAlreadyStarted`，处理 NotActive/Closing。另有进程内按 meter 串行的 admission 链，保证单进程内的到达顺序，README 说明多实例需要上游分区。
- 无 Dex 规则违规。
- 薄弱点：fake `addConsumption(reading)` 没有显式 reference 参数，只传了带 meter ID 和 sequence 的 Reading；与 c614a4d9 同样按"传入了 meter ID+sequence"判通过，README 写明它们是 idempotency reference。
- `done` 用 `doubleCodec` 计数，可用但不如整数直观。
- 状态读取用 describeFlow + getAttributes，并核对 runId 防止跨 run 读错，关闭后仍可读。
- 失败项：无。

rubric_passed/rubric_total: 8/8
