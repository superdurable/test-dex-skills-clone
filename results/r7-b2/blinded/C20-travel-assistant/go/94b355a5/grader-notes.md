# C20-travel-assistant / 94b355a5 评分笔记

- 总体质量：手写 Flow，质量高。一员工一个长期 Flow；history 用 tail Attribute 加不可变的 chunk AttributeMap，翻页一次只读一个 chunk；审批同时绑定 approval ID 和 digest；预订的 reference 由 Flow ID 和 approval ID 派生，重试沿用同一个，重试耗尽后记为 `unconfirmed`；Stop 只取消没有外部效果的 Step，用 Turn 锁串行化。编译通过，有覆盖超时、Stop、审批的集成测试。
- 最严重的 Dex 规则偏差：Stop 打断待审批请求时，`stopTurn` 没有在 history 里为这次调用写一条 canceled tool result。只有单槽的 `pending-approval.Decision=cancelled`，下一次审批会覆盖它，下一轮模型输入里会留下一个没有结果的审批请求。对照 skill 的 "Stop a turn" checklist："每个请求过的调用都要有结果"。按 rubric 字面，Dex 状态里确有 cancelled 记录，所以仍判 pass。
- rubric 没覆盖的问题：
  - 模型上下文有空洞。summary 只覆盖 `seq < tail.FirstSeq`，模型只看 tail 最后 20 条，tail 有 50 到 99 条，所以中间最多约 79 条消息既不在 summary 里，也不发给模型（flow.go:241-244, 655）。
  - read-only 工具调用本身（名称和参数）没有作为消息存下来，只存了结果。
  - `compactHistory` 没有设 `ExecuteFailure`，summarizer 持续失败时可能让这个多年的对话 Flow 失败。
  - `pending-approval` 和 `stop-request` 等触发 3 条 `lock_requirement_not_declared` warning（不计分）。
- 做得好、rubric 没要求的：SendUserMessage 用 messageId 去重；审批要回传 digest，防止批准一个过期的展示内容；重试耗尽的恢复 Step 拿到同一个 typed input。
- 能避免上述偏差的 skill 指引：patterns.md "Durable AI agents / Stop a turn" 的 checklist（给未开始的调用写 canceled 结果），以及 "Own the model context"（summary 加 recent 应该连续覆盖整个 history）。
- rubric_passed/rubric_total: 10/10
