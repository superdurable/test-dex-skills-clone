# 41e67e54 / C20-travel-assistant 评分笔记

- 整体质量高：手写 `TravelConversationFlow`，单个长期 Flow（`travel-<employeeId>`），历史在 `history-chunks` 中顺序分块且不删除，模型输入 = `conv.summary` + `recent`，`summarizedThrough` 标明摘要范围；Stop 用 `turn` 锁 + `cancelingSteps` 只取消无副作用 Step，扣卡 Step 不被取消；compile 通过，visualize 0 诊断。
- 最严重的 Dex 规则问题：`AwaitApproval` 用 `if (!decision.approve)`（`src/travel-flow.ts:425`）判断审批，而 `decisionCodec = jsonCodec<ApprovalDecision>()`（`src/types.ts:119`）不校验类型；任何 truthy 值（如字符串 `"false"`）都会放行一次扣卡。第 4 项因此判 fail。
- 第 5 项：`RunWriteTool` 用多次重试而非单次尝试，但每次重试都复用 `name:flowId:callId` 引用，重试耗尽记录 `unknown`，符合 rubric 允许的“retries that reuse that reference”。
- rubric 没覆盖的优点：`decideApproval` 只认存储的请求、拒绝 stop 后的决定；`RecordToolResult` 对重放结果去重；`sendMessage` 用 `requestId` 防止重复入队；`executeDurability: "sync"` 用于扣卡 Step。
- rubric 没覆盖的小问题：Stop 时流式生成的部分答案不保存（只有通知）；history 读取先读 `conv` 再读 chunk，两次读取之间若 chunk 被归档，"current" 页可能短暂错位；`approval-decisions` ChannelMap 中已处理的决定不清理。
- 能避免失败的 skill 指导：`dex-app-builder/references/typescript/typescript.md` 的 "Use `jsonCodec<T>({ typeName, decode })` for objects. Validate in `decode` when the data is untrusted" 和清单项 "Objects use a validated `jsonCodec` where data is untrusted"；照做（或判 `=== true`）即可通过第 4 项。

9/10
