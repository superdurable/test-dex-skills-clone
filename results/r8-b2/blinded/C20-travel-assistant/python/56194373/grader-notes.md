# 56194373 / C20-travel-assistant 评分说明

- 整体质量：手写 Flow，结构清楚、完成度高。分块 AttributeMap（`current`/`prev`/`a<idx>`）保留全部历史，翻页时只读一个 chunk；摘要用 `Meta.summarized_below` 标出覆盖范围；model choice 在 turn 开始时复制。Stop 是事务性 RPC，加 TURN 锁，只取消无外部副作用的 Step。写入工具用 SYNC、引用 `flow_id:call_id`，重试耗尽后读 attempt progress，记录 failed 或 unknown。
- 审批没有用按 call ID 分键的 ChannelMap，而是单个 Channel 加 `decide_approval` 里的 call_id 和 digest 校验，再加 AwaitApproval 里丢弃不匹配的 call_id。被取消的 Step 会把消息退回 Channel，过期的决定由这个 mismatch 循环吃掉。保证相同，判通过。
- 最严重的 Dex 规则问题：`CallModel`（最多 3 次）、`RunReadTool`（最多 3 次）和 `CommitModelOutput` 里的未知工具 `ValueError` 都没有 Execute failure route。模型服务短暂故障就会让 Step 重试耗尽并使这个要活很多年的会话 Flow 失败；而 controller 用 `IdReusePolicy.DISALLOW`，失败后这个员工的会话无法重开。skill 有对应规则："Exhausted retries become an explicit failure result or recovery Step"，Self-check 里也有 "retry exhaustion"。
- 次要问题：摘要器 `services.summarize` 在持锁的 `_append` 里同步调用（AwaitUserMessage 等 Step）。换成真实模型调用后，Stop RPC 会因锁冲突被拖住，controller 只重试约 3.6 秒。参考答案把摘要放在不持锁的 Step 里。
- 次要问题：没有一个明确的 Turn "stopped" 状态，只在历史里加一条 "(Answer stopped.)"，这条判通过；`watch` 每次都从空 token 开始读，不接收外部 resume token。
- rubric 漏掉的点：长生命周期 Flow 对模型和读工具重试耗尽的处理（上面这条），以及摘要是否在锁内调用外部服务（目前只算作不评分的 compaction 细节）。
- 本可避免失败的 skill 指引：Durable AI agents 的 Tools 一节（exhausted retries -> explicit failure result）和 Self-check 的 retry exhaustion 一项；"Stop a turn with canceling steps" 一节要求 Stop 不被长时间持锁的工作阻塞。

10/10
