# C11 ed49e9f3 评分笔记

- 整体质量高：每间房一个长期 RoomFlow，Flow ID 由受限字符集保证无歧义；PMS 调用在不加锁的 IssueRegistration，SaveRegistration 在 room_state 锁下同 commit 写 record、编号和 revision=1，controller 等 revision>0 即返回；key-card 调用不持锁，SaveKeyCards 加锁合并结果并递增 revision；Request ID + DISALLOW + ignoreAlreadyStarted 处理重复注册。
- 最严重的 Dex 规则问题：SetupKeyCards 的 RetryPolicy 虽为 3 次/30 分钟，但 onExecuteFailureProceedTo(RetryKeyCards) 等 1 分钟后又回到 SetupKeyCards（RoomFlow.java:128,180-193），形成无出口的回环，实质上永不放弃；永久错误也会无限重试，房间上不记录任何 key-card 失败。RetryRegistration 对 PMS 有同样的无限回环（RoomFlow.java:162-176），第 4 项没有预算条款，不影响得分。
- 好的地方：Java 阻塞 I/O 设了 client timeout（PMS 15s、key-card 8m30s，RoomServices.java:15-16），小于 method timeout；heartbeat timeout 9m 覆盖 8 分钟静默调用；RPC 带 expectedRevision 检查，能拒绝陈旧屏幕的修改。
- rubric 未覆盖：projection 用单个复合 Attribute room_state 投影到 jsonb，再用 generated columns 展开；这满足 SQL 查询，但列结构依赖 JSON 序列化字段名，算可接受的替代方案。
- dexcli visualize 的 4 个 warning（locked_method_external_call / start_input_unresolved / locked_method_uncertain_call）是 analyzer 误报：调用的是纯 record 方法，Registration 是 Room.java 里的嵌套 record；把 start input 类型嵌在 Flow 文件里就能消除 start_input_unresolved。
- services 日志：每个房间 PMS 和 key-card 各调用 1 次，引用稳定，没有重复 apply，也没有出现多个引用。
- 可避免失败的 skill 指引：SKILL.md 的 "An error that a Step method ... is retried until the retry budget runs out" 与 Workers and time bounds 一节要求重试预算有界；预算用完后的 failure route 应记录错误（如 key_card_error 加 revision）并保持房间打开，而不是用 Timer 回到原 Step。
- 9/10
