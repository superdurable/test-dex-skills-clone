# 38fa2767 / C20-travel-assistant 评分说明

- 总体质量高：手写 `TravelAssistantFlow`，调用路径清楚，真实调用了提供的 LLM、flights、policy、booking 服务，没有自己写 stand-in。
- 模型调用（`CallModel`，不加锁）和提交（`CommitModelResult`，持 `turn` lock）分开；Stop RPC、`decideApproval` 和写 turn 的 Step 都用 `turn.lock()` 串行化，竞态处理到位。
- booking reference 用 `${flowId}:${callId}`，重试时 reference 不变；服务日志证实 `timeout_after_apply` 之后用同一 reference 重试得到 `duplicate`，没有重复扣款。
- Stop 只取消没有外部副作用的 Step；已开始的 `ExecuteMutation` 会跑完，结果由 `CommitToolResult` 保存后再进入 `Resolve`。
- 没有发现严重的 Dex 规则违规。
- 次要问题 1：历史每条消息一个 AttributeMap instance，没有按 skill 的 sequentially chunked 布局分块。分页按已知 key 读，读取量有上限，所以判为通过；但实例数会随消息数无限增长。
- 次要问题 2：多年下来 active state 只增不减（没有归档），可能接近 64 MiB 的预算。reference 也不删除 chunk，rubric 没有区分这一点。
- 次要问题 3：Stop 后 turn 回到 `idle`，没有 `stopped` 状态，只用一条 `kind:"stopped"` 消息标记；approvals 用单个 Channel 加 callId 校验，而不是按 callId 键控的 ChannelMap。两者效果等价。
- rubric 漏掉的点：没有检查 state budget 和归档；没有检查 `Compact` 摘要失败时的降级（这里会保留全部消息，下次再试，处理得当）。
- 可以避免上述次要问题的 skill 指导：`flow-shapes-and-state.md#sequentially-chunked-attributemap`，以及 `ai-agents.md` 中“把 retained range 和 status 放在一个小 Attribute”的建议。
- rubric_passed/rubric_total = 10/10
