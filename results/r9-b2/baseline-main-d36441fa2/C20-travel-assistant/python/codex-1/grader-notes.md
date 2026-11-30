# C20 travel-assistant / run 933b67a9 评分说明

- 整体质量：高。基于 released `dex-agents==0.6.17` 和 `dex-python-sdk==1.45.17`，正确打开 compaction 并设 `retained_message_limit=None`（`travel_flow.py:262`），分页只读 `AgentMessageIndex` 加所需 chunk 实例（`controller.py:126-169`），避开了默认 retention 删历史和 `get_agent_snapshot` 全量加载这两个已知坑。
- 卡片工具用 `IDEMPOTENT_WRITE` + `requires_approval=True`，reference 由 `context.idempotency_key` 派生（含 Flow ID 和 call ID），每次重试相同；与 rubric 写的 single-attempt 不同，但属于"重试复用同一 reference"的合格设计。Stop 走 `cancel_turn`，库不取消 `CallTool`，已开始的预订会完成并保存。模型选择由库在轮次开始时快照（`session_flow.py:1449-1453`）。
- 最严重的问题：reload 读取（`controller.py:96-124` 的 `state`）不返回排队中的用户消息，也没用库的 snapshot；README 明说排队消息要等轮到才出现在 transcript。员工刷新后看不到自己已发但未处理的消息（item 8 失败）。
- objective：job.json 记录 compile=fail，visualize=skipped（本 case 不计分）；按记录填写。
- rubric 漏掉的点（好）：fake provider 用 SQLite ledger 模拟"预订后超时"并按 reference 查询对账，取消每个 booking 最多一次 credit，超出要求。
- rubric 漏掉的点（坏）：`state` 完全不读 queued-message Channel，rubric 只在 item 8 顺带要求；tool_call_id 由 scripted model 用 `step_execution_id` 拼出，替换成真实模型时要依赖库分配稳定 ID。
- 避免失败的 skill 指导：`dex-app-builder/references/core/patterns.md:1117`（一个只读 snapshot RPC 同时返回 history、pending 和 queued 消息）。若担心 `get_agent_snapshot` 全量加载，应把 queued 消息单独读出并合并到 `state`。

9/10
