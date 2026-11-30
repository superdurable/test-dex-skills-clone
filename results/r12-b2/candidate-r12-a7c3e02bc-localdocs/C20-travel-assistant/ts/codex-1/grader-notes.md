# 990a78ee / C20-travel-assistant 评分说明

- 整体质量高：基于固定版本 `@superdurable/dex-agents` 0.6.17（lockfile 指向 npm registry），正确处理了 0.6.17 默认不覆盖的三点：`retainedMessageLimit: null` 保留全部历史、工具代码把 `context.idempotencyKey` 派生的 reference 传给服务、卡片工具走内联 Step 而非后台 tool task。
- 分页读取（`src/controller.ts:127-172`）按 `AgentMessageIndex` 二分定位，只读需要的 chunk 与窗口实例，避开了 `list_agent_messages`/`get_agent_snapshot` 全量加载的陷阱，做得很好。
- 卡片工具用 `idempotent_write`（3 次尝试同一 key）而非 rubric 举例的单次尝试；因服务按调用方 reference 幂等、超时后查询恢复，耗尽后记 `outcome_unknown`，保证等价，判通过。
- 最严重的问题（item 8 失败）：reload 快照 `state()` 不返回排队中的用户消息，也没用库的 `getAgentSnapshot`。审批挂起时消息会一直排队，重载后员工看不到自己已发的消息。
- 遵循 skill `patterns.md` “Queued and steered messages”（让排队消息保持可查看）以及 rubric 要求的快照内容，读取 `AgentSnapshot.queuedMessages` 或单独的 queued RPC 即可避免。
- rubric 未覆盖的优点：SQLite 桩服务用唯一 reference 和“一张预订只退款一次”的唯一索引；`stop` 绑定 turnId；`RpcLockConflictError` 重试；消息长度与 requestId 去重。
- rubric 未覆盖的小问题：`start()` 用 25ms 轮询等待初始化；模型的 toolCallId 依赖 `turnId` 固定后缀，真实多工具调用时需模型提供唯一 ID（桩模型每 turn 只发一次调用，无影响）。
- 客观结果：typecheck 通过；visualize 跳过（无本地 Flow 文件，本用例不计分）。

9/10
