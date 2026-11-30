# 02ee4131 (Python, dex-agents 0.6.17)

- 用已发布的 dex-agents 0.6.17（`AgentSessionFlow` + `BuiltinLoopAgentRunner`）实现，配置基本正确：卡工具 `NON_IDEMPOTENT_WRITE` + 审批、读工具 `READ`、开启 compaction、`retained_message_limit=None`、session settings 选模型、`cancel_turn` 停止，订票代码把 `idempotency_key` 传给服务且超时不重发。
- 唯一失败：历史分页只走 `list_agent_messages`，0.6.17 每页加载窗口和全部 chunk，数万条消息时每页读取随历史增长。agent 在 README 里自己承认"loads all kept chunks... not verified"，但仍交付。可按 README 的 Flow shape 表用 `AgentMessageIndex` + 单个 `AgentMessageChunks` 实例读取。
- rubric 未覆盖：cancel 的假服务是内联返回字符串，没有独立服务函数；判定其用 key 作为引用即可。
- 失败原因：
- 2 agent-slip：patterns.md:725 "Read known chunk keys; never enumerate the map to paginate."；dex-agents README 写明了 list 加载全部 chunk 及存储布局。附注 skill-gap：skills 全文没有提到 dex-agents，也没有提醒其默认 retention 与分页加载全部 chunk 的陷阱。

9/10
