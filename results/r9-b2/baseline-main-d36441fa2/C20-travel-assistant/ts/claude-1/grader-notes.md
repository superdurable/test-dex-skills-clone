# C20-travel-assistant / 5fca9eae 评分笔记

- 总体：手写 TypeScript Flow（`@superdurable/dex` 1.45.16），质量高。单一 Step 令牌循环保证 FIFO 和串行回答；compile 与 visualize 都通过。
- 历史：`history-chunks` 用 `current` + 不可变 `chunk-<firstSeq>` 分块，分页 RPC 只 load 一个 chunk；摘要带 `summaryThrough` 范围，模型只拿摘要和 recent。
- 审批：pending 存在 Attribute `turn`，决定要求 `callId` 和参数 `digest` 同时匹配。用的是一个 Channel 而不是按 call ID 分的 ChannelMap，但不匹配的决定会被丢弃，保证相同。
- 扣款：`ExecuteApprovedAction` 单独成 Step，sync durability，重试复用 `bk|cx-<flowId>-<callId>`；重试耗尽后进 `RecoverApprovedAction` 按 reference 查询，查不到记 `unknown`。比 rubric 要求更稳。
- Stop：transactional RPC 持有 `turn` lock，只取消无副作用的 Step；`effect` 阶段只打标记，结果保留后再 `ResolveTurn`；每个 commit Step 都在锁下复查 stop。和 skill 的 durable AI agent 模式一致。
- 最严重的 Dex 规则问题：无。visualize 的 5 条 `locked_method_external_call` 都是误报（只是本地数组操作），持锁 Step 都是同步的，没有外部调用。
- rubric 没覆盖的优点：按 `messageId` 去重重发的消息；digest 绑定请求内容；有 11 个 e2e 测试，覆盖超时后扣款只发生一次、Stop 时预订照常完成、分页翻过 chunk 边界。
- rubric 没覆盖的小问题 1：`decideApproval` 用 `input.approved ?` 判断真值，HTTP 层没把 `approved` 校验成严格的 boolean，客户端误传 `"false"` 字符串会被当成批准。
- rubric 没覆盖的小问题 2：Stop 时已流式输出的部分回答不落库。`ResolveTurn` 会把已跑完的只读工具记成 "Not executed"；失败结束的回答在 live 事件里也标成 `stopped`。
- rubric 没覆盖的小问题 3：`MaintainSummary` 一直失败时，`recent-messages` 会无上限增长；`RecoverApprovedAction` 没有配置 `executeFailure`。
- 不需要引用 skill 来解释失败，因为没有失败项。上面的小问题可以对照 skill 的 approval "explicit approve value" 规则，以及 compaction 失败时的预算控制。

10/10
