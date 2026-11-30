# C20 run 08431d28 评分说明

- 总体质量高：手写 Flow，结构清晰。分块 AttributeMap 保存全部历史；summary 带显式范围 `coversBefore`；Stop 是持 `turn` lock 的 transactional RPC，只取消无副作用的 Step（CallModel、RunReadTool、AwaitApproval）；写操作在单独的 `ExecuteWriteTool` Step 里执行，reference 为 `<flowId>:<approvalId>`，重试复用同一 reference；超时用尽后记 `unknown`。e2e 覆盖了 Stop 后写操作仍完成、超时后不重复下单等场景。
- 最严重的问题（第 4 条失败）：审批只做 truthy 判断（`travel-conversation-flow.ts:232`），HTTP controller 又用 `!!body.approve` 强转（`main.ts:33`）。JSON codec 不校验类型，所以 `"approve":"false"` 或任何非空字符串都会批准一次扣卡。应该只接受字面量 `true`（参考答案就是这样做的）。
- rubric 没覆盖的风险：call ID 直接用模型给的 `callId`（fake 模型固定返回 `"c1"`），approvalId 为 `turnId-callId`。如果同一 turn 里多轮模型调用返回相同 callId，reference 和 approvalId 会重复：第二次预订会被服务端去重吞掉；双击时多发的一条审批消息，也可能误放行同一 turn 里后一个同 ID 的请求。参考答案由 Flow 自己分配 `call-<seq>-<n>`，更稳。
- rubric 没覆盖的优点：approval 同时绑定 approvalId 和 tool+args 的 fingerprint；Stop 与审批的竞态处理得当（陈旧的审批消息因 approvalId 不同被丢弃）；消息按 messageId 去重。
- 其他小问题：`respondToApproval` 不持锁也不改状态，双击时会往 Channel 发两条审批消息（靠 approvalId 过滤，配合上一条风险才会出事）；被 Stop 打断的回答，部分文本只在 Stream 里，不进历史（README 已说明，可接受）。visualize 的 5 个 `locked_method_external_call` 警告都是本地 helper 引起的误报。
- 对应 skill 指引：`dex-app-builder/references/core/patterns.md:1092-1100` 要求给每个 tool call 分配稳定 ID，审批用以 tool-call ID 为 key 的 ChannelMap。照做（Flow 自己生成 call ID，审批按 call ID 分 ChannelMap 实例）可以消除 ID 重复和陈旧审批的风险。skills 里没有"只认字面量 `true`"的明文规则，第 4 条的失败只能靠应用自己校验输入类型来避免。

9/10
