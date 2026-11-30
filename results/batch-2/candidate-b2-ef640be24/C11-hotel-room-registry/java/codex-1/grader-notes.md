整体质量较好：实体 Flow 每个房间一个，Flow ID 用 base64url 编码，没有歧义。用 Request ID 加 DISALLOW 去重，RPC 带 revision 锁和 expectedRevision 检查，revision 水位等待写法正确，visualize 通过。
最严重的 Dex 规则问题：key-card Step 只设了 method timeout（RoomFlow.java:31）。它沿用默认的短 heartbeat timeout，一次健康的、持续几分钟的静默调用会被判失败并重试，而且 retry 预算是默认值。
设计取舍：房间的各个字段合成一个 JSON Attribute `room`，投影成 jsonb 列。分析师要写 `room->>'status'` 来查询。业务上可以接受，但比逐列投影难用。
rubric 漏掉的点：第 4 项。六份解答都用初始 Attribute 在 start 时保存记录，第一个 Step 是 key-card 但不等待它，保证相同，所以判通过；rubric 的失败条款需要改写。另外，rubric 没有给 `repairRoomProjection` 这种重放投影的运维 RPC 加分。
失败项 5 原因：skill-gap。规则只写在 dex-sdk/references/core/step.md:165（默认 heartbeat timeout 很短，静默的 provider 调用要把它调高）和 step.md:154（显式设置 retry total duration）。dex-sdk/references/java/primitives.md:143-158 的 StepOptions 示例和说明只有 `executeMethodTimeout` 加 `maximumAttempts`，没有警告默认 heartbeat timeout 很短，Java agent 照着示例写就会漏掉。
9/10
