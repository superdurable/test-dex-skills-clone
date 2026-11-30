# 1ce84c6c (Python, hand-written Flow)

- 整体质量好：分块历史 + `previous` 副本、摘要区间 `summary_through`、单 Step 卡操作复用 `flow_id:call_id`、重试耗尽后按引用查询记录真实结果，结构清晰，并带真实 Server 测试。
- 最严重的 Dex 规则问题：Stop 没有与 turn 写入方共用锁。`stop_answer` 只写独立的 `STOP_REQUEST`，避免了互相覆盖，但 rpc.md:72 说明取消集合按提交时选择；队列里有消息时，旧回合结束、新回合开始后 Stop 才提交，会取消新回合的 `CallModel`/`CompactHistory`，而 `ResolveStoppedTurn(旧ID)` dead-end，会话永久卡在 running。
- 根因：`CallModel` 在整个模型调用期间持有 `TURN` 锁（flow.py:355 `history_options`），所以 Stop 无法加同一把锁；参考答案把模型调用和提交拆开解决此问题。
- rubric 未覆盖：call ID 由（假）模型生成而非 Flow 分配，但在运行前持久化，且引用带 Flow ID，可接受。`decide_approval` 无锁但用 call_id 与 Channel size 校验，Step 端再次按 call_id 过滤。
- 失败原因：
- 7 agent-slip：patterns.md:769 "The Stop RPC and every Step that writes turn state declare the same turn-state lock." 与 rpc.md:72-73 已明确，agent 未遵守。

9/10
