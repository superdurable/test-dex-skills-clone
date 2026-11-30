整体质量较好：每个房间一个 `RoomFlow`；Flow ID 的分隔符 `~` 被字符集排除；去重用 Request ID 加 DISALLOW；RPC 带 version 锁和 expected_version 检查；水位等待写法正确；有失败路由；用 Channel 让 Flow 保持打开。
最严重的 Dex 规则问题：key-card Step 没有设置 `heartbeat_timeout`（room_flow.py:72-81）。默认的 heartbeat timeout 很短，健康的几分钟静默调用会被判失败；另外也没有设置 retry total_duration。
次要问题：controller 把 `key_card_status = "pending"` 作为初始 Attribute 写入（app.py:94），这是由调用方决定状态，与 core/client.md:12 相冲突。注册信息里没有 last cleaned 字段。rubric 都不计分。
rubric 漏掉的点：第 4 项。六份解答都在 start 时用初始 Attribute 保存记录，第一个 Step 做 key-card 且不等待它，保证与 rubric 要求相同，所以判通过；rubric 的失败条款需要改写。
失败项 5 原因：skill-gap。规则只写在 dex-sdk/references/core/step.md:165，内容是默认 heartbeat timeout 很短，静默调用要调高。dex-sdk/references/python/primitives.md:236-277 的 StepOptions 一节没有提醒默认值很短，示例是一个每秒 heartbeat 的循环，没有说明一次静默的 provider 调用该怎么设置。
9/10
