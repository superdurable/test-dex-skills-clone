# d488a682 / C20-travel-assistant 评分说明

- 整体质量高：手写 `TravelAssistantFlow`，turn 状态集中在 `convo`，所有写它的 Step 和 Stop RPC 都锁 `convo`；外部调用都在不持锁的 Step 里（`CallModel`、`RunReadTool`、`RunBookingTool`、`Compact`），Stop 不会等模型调用。
- 预订 reference 为 `${flowId}:req-${seq}`，所有重试复用它；log 显示 504 timeout_after_apply 后得到 duplicate 200，`applied_more_than_once` 为空；重试用完记成 outcome unknown，不换 reference 重订。
- Stop 只取消无副作用的 Step；已 admitted 的预订跑完，`commitTool` 记下结果后进 `ResolveStopped`，与参考设计一致。
- 没有发现严重的 Dex 规则违反。
- 偏离 skill 建议但不扣分：history 每条消息一个 AttributeMap 实例，不是 sequentially chunked map（分页按已知 key 最多读 200 个，有界）；summary 覆盖范围没有显式字段，靠 `Compact` 在同一次提交里写 summary 和 window 来保证一致（范围即 window[0].seq 之前）；Stream 逐 token 直接写，没用 buffered text writer。
- rubric 没覆盖：`services.ts` 把多个 tool_calls 拼成一个调用，并行工具调用会退化成未知工具（不会误扣款，但答案退化为纯文本）。
- rubric 没覆盖：审批用单个 Channel 加 requestId 校验，不是 ChannelMap；过期审批消息被消费后继续等待，效果等价。
- rubric 没覆盖：`getSnapshot` 不含最近历史，reload 要另读 history 页，两次读取不在同一快照里。
- 客观结果：compile pass；visualize 在 job.json 中为 error，本案例不计分，score.json 记为 fail。
- 遵循 ai-agents.md（small state 里存 summarized range、用 chunked map）和 stream.md（buffered writer），上述偏离都可避免。

rubric_passed/rubric_total: 10/10
