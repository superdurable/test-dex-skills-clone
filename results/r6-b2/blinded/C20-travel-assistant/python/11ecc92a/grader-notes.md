# C20-travel-assistant / 11ecc92a 评分说明

- 整体质量：基于 `dex-agents==0.6.17` 的简洁实现（`travel.py` 160 行），compile 通过，visualize 因无本地 Flow 文件跳过（本 case 不计分）。工具 effect、审批、Stop、模型切换、Stream 与 snapshot 都正确使用了库的已发布行为，README 对假设（服务端按 reference 去重）说明得很诚实。
- 最严重的 Dex 规则问题：分页历史只走 `list_agent_messages`（`travel.py:156`），而该 RPC 用 `load_attribute_maps=(AGENT_MESSAGES, AGENT_MESSAGE_CHUNKS)` 加载全部 chunk（`session_flow.py:1397`）。数万条消息时每次翻页都加载全部历史，违反"分页读只加载有界状态"，item 2 失败。README 自己承认了这一点，但没有按库 README 的方式（message index + 单个 chunk 实例）实现有界分页。
- 做得好的地方：`retained_message_limit=None` 关掉了默认删除；book/cancel 用 `IDEMPOTENT_WRITE` + `requires_approval=True` 并把 `context.idempotency_key` 传给服务，key 含 flow ID，跨员工唯一；卡片工具在 `CallTool` 中运行，`cancel_turn` 不会取消它；`stop` 要求显示的 turn ID，防止迟到点击取消后续 turn。
- rubric 未覆盖的点：选 `IDEMPOTENT_WRITE`（最多 3 次重试，同一 key）而不是 `NON_IDEMPOTENT_WRITE` 单次尝试，正确性完全依赖服务端按 reference 原子去重；rubric 接受"重试复用 reference"，但若服务只"接受"而不去重，就会重复扣款，单次尝试 + `outcome_unknown` 更稳妥。fake 服务把 reference 截成 12 位 hash 只用于显示，不影响评分。
- 可避免失败的 skill 指引：`skills/dex-sdk/references/core/patterns.md#sequentially-chunked-attributemap`（分页按已知 key 只加载一个 chunk），以及 dex-agents README 的 "Message storage and retention" 一节中直接读 message index 加单个 chunk 的做法。

rubric_passed/rubric_total: 9/10
