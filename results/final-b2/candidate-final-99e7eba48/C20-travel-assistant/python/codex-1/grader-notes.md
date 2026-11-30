# 7789176c (Python, dex-agents 0.6.17)

- 总体：正确使用已发布的 dex-agents：compaction 打开且 retained_message_limit=None，扣卡工具 NON_IDEMPOTENT_WRITE 加 requires_approval，工具里使用 idempotency_key，Stop 调 cancel_turn，模型选择走 session settings（每回合开始时快照）。代码很短，库默认行为覆盖了大部分要求。
- 最严重的问题：历史分页只用 list_agent_messages，0.6.17 每次分页加载全部保留的块；对“几万条消息、按页读取”的要求，每页读取量随历史增长，不是有界读取。README 没有提到这一点。
- 次要：预订和取消“服务”就是工具函数本身返回的字符串，没有单独的服务函数；key 被当作引用使用，按通过处理。
- rubric 漏掉：无明显遗漏。
- 失败原因分类：
  - item 2: `skill-gap`：dex-sdk/references/core/patterns.md:769 只说“check their message retention and paging defaults”并链接 agents reference，没有说明 list_agent_messages/get_agent_snapshot 会加载全部块，也没有指出有界分页要读 AgentMessageIndex 再读一个块实例。agent 按提示修好了 retention，却没有处理分页。
- 9/10
