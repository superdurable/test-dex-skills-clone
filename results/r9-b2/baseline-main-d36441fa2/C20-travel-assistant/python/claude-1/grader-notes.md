# C20 ba8bf40e 评分说明

- 总体质量高：手写 `TravelAssistantFlow`，单一“令牌”Step 链 + `conversation` 小 Attribute + 50 条一块的 `history-chunks` AttributeMap + `recent-window`，结构清晰，Stop、审批、扣卡、分页、模型切换都按 skill 的 Durable AI agents 形状实现。
- Stop 设计正确：RPC 与所有写 turn 的 Step 共用 `CONV_LOCK`；只取消 `CallModel`/`RunReadTool`/`AwaitApproval`；`ResolveTurn` 在 `inflight_call_id` 存在时 dead-end，由扣卡结果 Step 经 `AdvanceTurn` 回到 resolution，重复的 `ResolveTurn` 靠 turn id 幂等。
- 审批比 rubric 更严：除 call ID 外还核对参数 fingerprint，并拒绝重复和迟到的决定。
- 最严重的 Dex 规则问题（rubric 未覆盖）：`CallModel`（3 次重试）和 `SummarizeContext`（默认 4 小时重试）都没有 `on_execute_failure_proceed_to`；模型或摘要服务持续故障时重试耗尽会让整个多年的会话 Flow 失败。skill error-handling / patterns.md “Exhausted retries become an explicit failure result or recovery Step” 若遵守即可避免（参考答案有 `RecordModelFailure`，摘要失败也走提交 Step）。
- 次要：`ExecuteCharge` 用 5 次重试而非单次尝试；因服务按调用方 reference 去重，rubric 允许，但 skill 默认推荐非幂等写单次尝试。
- 次要：`dexcli visualize` 报 `lock_requirement_not_declared`（`conversation` 未声明 `writes_require_lock`），实际所有写入者都持锁，属于声明缺失；`CallModel` 重试会重复流式输出，无 Stream 标记（不计分）。
- 次要：Stop 不取消正在进行的 `SummarizeContext`（它发生在 turn 结束后，不属于当前回答，不影响评分）；已决定但被取消的审批消息会残留在 `approvals` ChannelMap 中，无害。
- rubric 漏掉的点：模型 Step 重试耗尽的恢复路径、长期会话的总状态体积（README 已提示需自行归档）。

rubric_passed/rubric_total: 10/10
