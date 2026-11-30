# 6b670d2c (C20-travel-assistant, Python, dex-agents 0.6.17)

- 整体质量：高。基于 `dex-agents==0.6.17` 和 `dex-python-sdk==1.45.17`，把 rubric 列出的 0.6.17 默认缺口都显式处理了：`retained_message_limit=None`、分页只读 `AGENT_MESSAGE_INDEX` 加重叠的 chunk 实例、卡类工具用 `context.idempotency_key` 作为 provider reference、Stop 走 `cancel_turn(turn_id)`。
- 最严重的 Dex 规则问题：无明确违规。book/cancel 用的是 `ToolEffect.IDEMPOTENT_WRITE`（`CallTool`，最多 3 次尝试），不是 rubric 示例里的单次尝试工具；因为每次重试都复用同一个 reference，provider 按 reference 去重（`travel_flow.py:123-135`），保证仍然成立，按"重试复用 reference"判为通过。缺点是正确性依赖 provider 去重，如果真实服务只是"接受" reference 但不去重，就会重复扣款；`NON_IDEMPOTENT_WRITE` 加 `outcome_unknown` 更稳妥。
- `cancel_turn` 不取消 `CallTool`（`session_flow.py:1238-1245`），工具也不是后台 task 模式，所以已开始的预订会跑完并保存结果。
- 模型切换由库在 turn 开始时复制到 `TurnSessionSettings`（`session_flow.py:1452`），`resolve_model` 从 turn settings 读取。
- rubric 没覆盖的问题：关闭 retention 后 Flow 状态会无限增长，方案靠 `dex-dev.yaml` 把 `maxFlowStateBytes` 调到 256 MiB 来兜底，几万条消息、持续多年时仍可能触到上限（per-run state budget 不计分）。`history()` 每次都读整个 message index，index 大小随 chunk 数线性增长（README 认可的做法）。
- rubric 没覆盖的优点：`reload` 用 Stream 尾部 resume token 回放当前 turn 的事件；send 支持 `--message-id` 映射到 RPC request_id，做重试去重；approve/reject 只认 `approved=True`。
- objective：compile pass；visualize fail，因为分析的是 `.uv-cache` 里库的 `session_flow.py`，本 case 不计分。
- 可以避免风险的 skill 指引：durable-ai-agents 里"有外部效果、不可重复的写操作用单次尝试，不确定时记录 outcome unknown"。

10/10
