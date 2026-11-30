# 2329e26c (Python, dex-agents 0.6.17)

- 整体质量好且很紧凑：pin 了 `dex-agents==0.6.17`，开启 compaction，`retained_message_limit=None`，读工具和写工具分开，写工具要审批并传入 `context.idempotency_key`，Stop 用 `cancel_turn`，模型切换用 session settings。
- 卡片工具是 `IDEMPOTENT_WRITE`（最多 3 次，key 相同），不是 `NON_IDEMPOTENT_WRITE` 单次尝试；rubric item 5 接受复用同一 reference 的重试，假服务也按 reference 去重，所以判通过。它在 CallTool 里同步运行，`cancel_turn` 不会取消已经开始的调用。
- 最严重的问题（item 2）：分页只用 `list_agent_messages`，0.6.17 里它每页都加载全部保留的 chunk。README 自己承认这一点，但没有改成读 `AgentMessageIndex` 再读一个 `AgentMessageChunks` instance。
- 失败原因：
- 2 docs-gap：skill（`patterns.md:791`）把代理引到 `reference/agents/session-limits#message-retention`。0.6.x 版的这一页（origin/main 3addc9553）只讲 retention 和用 `list_agent_messages` 复制，没有写 list/snapshot 会加载全部保留的 chunk，也没有给出有界的分页读法（用 Client Attribute 读取 `AgentMessageIndex`，再读一个 `AgentMessageChunks` instance）。代理检查过并写明了限制，但参考页里没有解决办法。

rubric_passed/rubric_total: 9/10
