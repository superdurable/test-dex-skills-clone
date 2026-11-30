整体质量较好：Flow ID 用 base64url 编码，没有歧义。用 Request ID 加 DISALLOW 去重，冲突时比对 Flow 里保存的 registration 再拒绝。所有写入方都持有同一把 `room` 锁，并做 expectedRevision 检查。屏幕刷新用水位等待，写法正确。
最严重的 Dex 规则问题：key-card Step 已经把 method 和 heartbeat timeout 都调到 10 分钟，但没有设置 `executeRetry`（room.ts:20），retry 预算停留在很长的默认值，也没有失败路由。
设计取舍：房间的各个字段合成一个 JSON Attribute 投影到 jsonb 列，分析师要用 `room->>'status'` 来查询。另外 `RecordKeyCards` 没有写 inputCodec；SDK 对 JSON 对象允许省略（step.d.ts:187-194），所以没有问题。
rubric 漏掉的点：第 4 项。六份解答都在 start 时用初始 Attribute 保存记录，第一个 Step 是 key-card，而且不等待它，保证与 rubric 要求的相同，所以判为通过；rubric 的失败条款需要改写。
失败项 5 原因：agent-slip。dex-sdk/references/core/step.md:154 明确写着 "Always set the retry total duration explicitly for a long-running Step, because its default is long."，agent 遵守了同一节的 heartbeat 规则（step.md:165），却忽略了这一条。
9/10
