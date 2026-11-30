# C20 run 81e93b51 评分笔记

- 总体质量高：手写 `ConversationFlow`，以 `turnLock`（`TurnAttr`）串行化 Stop、审批和所有推进 turn 的 Step；`callModel`、`runTool` 不持锁，靠 `InFlightCall` 保证同一时刻只有一个历史写入者，设计清楚。
- 历史用 `MessagesAttr` 顺序分块（50 条一块，key 为首个 Seq），从不删除；分页 RPC 由 Controller 按 token 只加载一块；`Summary.Through` 给出明确的摘要范围。
- 写类工具：调用 ID 先落盘，`PendingApproval` 绑定 `CallID` 和 `Digest`；`providerReference(flowID, callID)` 在重试中不变，重试耗尽后 `reconcileTool` 按同一 reference 查询，查不到记为 `unknown`。
- 最严重的 Dex 规则问题（不影响评分）：turn ID 直接取客户端给的 message ID（`travel/flow.go:489-492`），call ID 和 booking reference 都由它派生；`SendUserMessage` 不校验同一会话内 ID 唯一，若客户端复用 ID（request ID 去重过期后），新预订会得到旧 reference，被服务当作重复请求，或被 `hasResult` 直接跳过。按 skill 的 idempotency key 规则，应由 Flow 分配 turn 序号。
- 次要：`recoverModelCall` 不在 Stop 的 `CancelSteps` 里，也不检查 turn 是否仍活跃（`travel/flow.go:726-742`），极窄窗口下 Stop 后会多追加一条道歉消息。
- 次要：`summarizeHistory` 只折叠 current 块内消息，摘要落后时已归档的未摘要消息会被跳过；`ModelWindow=30` 小于 `SummarizeAfter=40`，部分消息既不在摘要也不在窗口里（compaction 策略细节，rubric 不计分）。
- `ApprovalDecisions` 是普通 Channel 而非按 call ID 的 ChannelMap；陈旧决定只会唤醒一次 `routeTurn` 并回到等待，审批本身绑定在 Attribute 上，因此等价安全。
- dexcli visualize 有 3 个 warning（`lock_requirement_not_declared` x2、`unused_resource`），实际写者都持 `turnLock`，可通过 `dex.WritesRequireAttributeLock` 声明消除。
- rubric 未覆盖：turn/call ID 的会话内唯一性、恢复 Step 与 Stop 的交互、摘要窗口与模型窗口的衔接。

10/10
