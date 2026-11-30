# f85a4115 (TypeScript, dex-agents 0.6.17)

- 用 `createAgentSessionFlow` + `BuiltinLoopAgentRunner` + 自定义 `ToolSource`，配置正确：写工具 `non_idempotent_write` + 审批、读工具 `read`、compaction 开启、`retainedMessageLimit: null`、`cancelTurn`、session settings 选模型，`idempotencyKey` 传给假服务。代码极简（约 80 行）。
- `@superdurable/dex` 钉在 1.45.8（registry 存在），不是最新但为已发布版本。
- 唯一失败：历史分页只走 `listAgentMessages`，0.6.17 每页加载窗口和全部 chunk。TS 包 README 明确给了"读 `AgentMessageIndex` 再读一个 chunk 实例"的示例，agent 在 README 里承认是"release blocker"仍交付。
- rubric 未覆盖：没有超时后按引用查询的逻辑，但库的单次尝试 + outcome_unknown 已满足"不换引用重发"。
- 失败原因：
- 2 agent-slip：patterns.md:725 "Read known chunk keys; never enumerate the map to paginate."；dex-agents TS README 有索引 + 单 chunk 读取示例。附注 skill-gap：skills 未提及 dex-agents 及其分页/retention 陷阱。

9/10
