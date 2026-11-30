# C20 / e50e27e4 评分笔记

- 总体质量高：这是一个手写 Flow，结构与 skill 的 "Stop a turn with canceling steps" 模式一致。长调用 Step（GenerateAnswer、ApplyCardOperation、SaveTranscript）不持锁。短提交 Step 和 Stop、approval RPC 共用 CONVERSATION 锁。卡操作在 decide_approval 的同一次提交里标记为 effect（admitted），Stop 不会取消它。
- 外部服务全部是真实调用。services-log 显示：timeout_after_apply 之后，用同一 reference 重试得到 duplicate；applied_more_than_once 为空。
- 完整历史存在 SQLite 里，按 run_id+seq 存，幂等追加。Flow 只保存游标、summary 和最近 12 轮。按规则 6，这算外部存储，可接受。
- 唯一失分（第 2 项）：rubric 要求 summary 覆盖一个显式的消息范围，Conversation(travel_types.py:34-39) 没有 summarized range 字段，范围只能用 saved_count 减去 recent 推算。skill ai-agents.md "Keep the conversation in Dex" 要求在小 Attribute 中保存 summarized range，照做即可避免。
- 最严重的 Dex 规则问题（rubric 未覆盖）：LIVE Stream 每收到一个 delta 就写一次累计全文（travel_services.py:123-125）。写入字节量随回答长度平方增长，而 8MB 容量由同一 Flow type 的所有员工共享。skill stream.md "LLM tokens: use the buffered text writer" 要求改用 buffered text writer。
- 次要问题一：SaveTranscript 读改写 CONVERSATION 时不加锁，靠阶段约束避开 RPC 写入，结果正确但脆弱。
- 次要问题二：ApplyCardOperation 遇到 400/404/422 以外的永久失败时，会通过 RetryCardOperation 无限重试，这一轮永不结算，后面排队的消息全部被堵住。
- 调用 ID 由 run_id 和 step_execution_id 派生。按 skill 的 "IDs across repeats"，时间旅行后新建的 Step execution 可能复用旧 ID。rubric 没有覆盖这一点。
- rubric 未覆盖的优点：stale ID 返回 accepted:false；停止后才到达的卡操作结果仍写入历史；send 带 request_id，可安全重试。
- rubric_passed/rubric_total: 9/10
