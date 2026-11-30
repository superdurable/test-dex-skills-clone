# 39125861 C20-travel-assistant 评分笔记

- 整体质量高：手写 `TravelConversationFlow`（TypeScript，`@superdurable/dex` 1.45.16），typecheck 和 `dexcli visualize` 均通过且无诊断。模型调用与提交拆开（`CallModel` 无锁，`CommitModelResponse` 持锁），所有写 turn 状态的 Step 共享 `stateLocks`，Stop RPC 锁 `turn-state` 且 `isTransactional`，设计与参考答案同构。
- 分页历史：`history-chunks` 有一个可变 `current` 和不可变归档 chunk，分页用 `getAttributes` 按 key 读单个 chunk；摘要只裁剪 `recent-messages` 模型窗口，从不删历史；`summarizedThrough` 给出明确范围。
- 卡片工具：引用 `${flowId}:${call.id}` 在重试间稳定，重试耗尽进 `ToolRunFailed` 记录 outcome unknown；写入中 Stop 走 `stopMode: "deferred"`，结果保存后再结束 turn。
- 最严重的 Dex 规则问题：`CompactContext`（`src/travel-conversation-flow.ts:533-535`）设置了 `executeRetry: { maximumAttempts: 3 }` 却没有 `executeFailure`，摘要器连续失败会按默认行为让整个多年对话 Flow 失败；之后 `IdReusePolicy.ALLOW_IF_PREVIOUS_FAILED`（`controller.ts:43`）会用空状态新开一个 run，旧历史在新 run 里不可见。参考答案把摘要失败路由到提交 Step 并沿用旧摘要。core/step.md 写明了“Execute retries exhausted: fail the Flow (default)”，patterns.md 也要求 “Route exhausted retries with the execute failure route”，照做就能避免。
- 次要问题：turn ID 与 call ID 由客户端提供的 `messageId` 派生（`flow.ts:179,246`），去重窗口只有最近 200 条（`flow.ts:182`）。客户端在 200 条之后复用 `messageId` 会得到同样的预订引用，订票服务会返回旧订单而不会新订。`decideApproval` 在 Flow 内按真值判断 `input.approve`（`flow.ts:683`），只靠 HTTP 层的 `=== true` 保证显式批准。
- rubric 没覆盖的地方：上面的摘要失败让 Flow 失败（rubric 没有检查“非卡片 Step 重试耗尽”的路由）；README 自己承认没有 continue-as-new，单个 run 的事件历史会无限增长。做得好但 rubric 没奖励的：审批带 fingerprint，绑定的是具体请求；`answer-restart` 事件标出重试后的重新输出；`sendMessage` 用 `requestId` 和 `messageId` 双重去重。
- 没有失败项，所以没有需要归因到 skill 指引的失败。
- 10/10
