# C20-travel-assistant / 6ad97226 评分说明

- 总体：手写 Go Flow（`ConversationFlow`），质量高。编译通过；visualize 通过，有 3 个 warning：`lock_requirement_not_declared`、`unreachable_step resolveStop`、`unused_resource answer-text`，后两个参考答案也有。状态都在 Dex 里：分块 AttributeMap、ModelContext 里存 summary 和明确的 `SummaryThroughSeq`、TurnState 和 PendingApproval。Stop 是持 Turn lock 的 transactional RPC，取消的 Step 列表只含没有外部副作用的 Step。booking/cancel 有 Lookup 对账，最后落到 unknown。
- 最严重的 Dex 规则问题（不影响打分）：审批用的是一个 `Approvals` Channel，没有用 skill 要求的按 tool-call ID 分的 ChannelMap（patterns.md「Approvals and questions」）。`awaitApproval` 在 Execute 里核对 CallID 和 Digest，不匹配就丢弃，所以一次审批只能放行对应的那个 call，保证等价。代价是：重复提交或已过期的审批会留在队列里，被下一个审批等待消费掉再丢弃。
- 评分细则漏掉的缺陷：Stop 会取消正在跑的 `runReadTool`，但 `stopTurn` 只给 `planned`/`awaiting-approval` 状态的 call 写 canceled 结果（flow.go:224-231），没给 `running` 状态的读工具写。下一次模型输入里会留下没有 result 的 tool call。skill 清单要求「never started or never finished」的 call 都写 canceled 结果，按 skill 这条做就能避免。
- 细则漏掉的其他小问题：写工具重试 4 次，用的是同一个 reference，细则允许，但 skill 默认要求一次尝试；`compactContext` 没设 `ExecuteFailure`，summarize 一直失败时 turn 会卡住，只能靠 Stop 结束。
- 细则漏掉的优点：审批用 digest 绑定到确切的参数；SendMessage 和 Decide 带 RequestID 去重；Stop 遇到 lock conflict 会重试；有真实 Server 的 e2e 测试。
- 设计取舍：booking 进行中按 Stop 时，turn 要等写操作完成才结束，和参考答案一致。
- 本次没有失败项，所以不涉及「按哪条 skill 能避免」的分析。

rubric_passed/rubric_total = 10/10
