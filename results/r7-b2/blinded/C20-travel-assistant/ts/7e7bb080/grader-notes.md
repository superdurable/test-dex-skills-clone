# C20-travel-assistant / 7e7bb080 评分笔记

- 总体质量：高。手写 `TravelConversationFlow`，每员工一个长期 Flow；顺序分块 `history-chunks` AttributeMap，永不删除，按已知 key 一页读一个 chunk；摘要 `throughSeq` 明确覆盖范围；回合开始时复制模型选择；读工具免审批；预订和取消各自一个 SYNC Step，reference 为 `${flowId}:${callId}`，重试耗尽后按 reference 对账，再失败就记 unknown。Stop 持 turn-state lock，只取消无外部副作用的 Step，effect 阶段一律不取消。compile 和 visualize 都通过，还有覆盖关键竞态的 e2e 测试。
- 最严重的 Dex 规则问题：没有阻断性违规。审批用单个 `approval-decisions` Channel 加 callId/digest 校验，没用 skill 推荐的按 call ID 分键的 ChannelMap。Stop 取消 AwaitApproval 后，已发布的旧决定会留在 Channel 里，下一次审批先消费它并因不匹配继续等待（`travel-flow.ts:436-438`）。这样能用，但不如 ChannelMap 干净。
- 次要问题：`getConversationSnapshot` 不返回最近历史，重新加载要另调 `readHistory`。skill 建议一个快照 RPC 一次返回历史、待审批和排队消息。`ApplySummary` 没声明 `inputCodec`。
- rubric 没覆盖的优点：审批绑定请求 digest（员工、工具、参数），拒绝过期或篡改的审批；重复审批由 `decided` 和 requestId 去重；效果 Step 用 `executeDurability: "sync"`，并读取 `attemptProgress`；对账 Step 避免了“超时后再订一次”。
- rubric 没覆盖的风险：一个 chunk 100 条消息时，长工具结果可能接近单个 Attribute 值的大小上限，代码没做单条大小控制（只限制了用户消息 8000 字符）。多年运行的 Flow 执行历史只靠 server 配置，没有压测（README 已说明）。
- 对照 skill：改用 patterns.md「Durable AI agents / Approvals」推荐的 ChannelMap（按 tool-call ID 分键），并按「Long waits and the browser」让快照 RPC 一并返回最近历史，就能消除上面两个次要问题。

rubric_passed/rubric_total: 10/10
