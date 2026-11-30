# 521f4ce8 C20-travel-assistant 评分笔记

- 整体质量高：手写 `TravelConversation` Flow，一个 `conversation` Attribute 用 `phase` 状态机管理 turn，所有写 turn 状态的 Step 和 `StopAnswer`/`DecideApproval` RPC 共用 `state` lock，每个 Step 在边界复查 `job.matches`，Stop 竞态处理正确。
- 审批没有用 ChannelMap，而是 RPC 在 lock 下比对 `ApprovalID` 并直接 `NextSteps` 调度 `beginCardOperation`；Flow 在等审批时没有活动 Step（DeadEnd 后保持运行），这是合法的等价设计。
- 最主要的 Dex 规则偏离：完整历史没有放在 sequentially chunked AttributeMap，而是由 `archiveHistory` 写到 Worker 本地文件系统（`store.go`），controller 直接读磁盘。skill（patterns.md "Durable AI agents"）要求消息存在 chunked AttributeMap；外部归档虽然幂等（put-before-commit），但多 Worker 部署需要共享存储，Time Travel 回退后会与归档冲突导致 Step 永久失败。按 rubric 的等价机制条款判为 pass。
- 摘要只是对旧消息做 excerpt 折叠（`Summary.fold`），不是模型生成的摘要，信息损失大；属于"压缩策略细节"，不计分。
- rubric 漏检：booking reference 是 `digest(employee, turn, "book")`，按 turn 而不是按 call；同一 turn 内若模型提出第二笔预订，会复用同一 reference，被 Lookup 当作已完成（不会重复扣款，但第二笔静默丢失）。本解答的 fake model 走不到这条路径。call ID 也同理按 turn 生成。
- rubric 漏检（正面）：`applyCardOperation` 每次重试前先 `Lookup`，SYNC durability，重试耗尽进入 reconcile 记录 `unknown`；cancel 收据按 booking reference 落盘，防止重复退款。
- `dexcli visualize` 有 `lock_requirement_not_declared` warning，未声明 `WritesRequireAttributeLock`，不计分。
- 若遵循 skill "Sequentially chunked AttributeMap" + "Own the model context in Dex"，可避免外部归档偏离；若遵循 "Pass the stable call ID to integrations"（每个 call 独立 ID），可避免同 turn reference 冲突。

10/10
