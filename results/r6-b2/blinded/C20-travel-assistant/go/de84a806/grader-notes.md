# C20 de84a806 评分笔记

- 总体：用 dex-agents Go core v0.6.17（`builtinloop.NewBuiltinAgentSessionFlow`）+ JSON-lines 控制器，编译通过；README 诚实标明这是不完整原型。审批、单次执行写工具、FIFO 队列、事件流和快照都正确交给库完成。
- 最严重问题：Stop 和 summary-plus-recent 上下文完全没有实现（`main.go:197` 直接返回 unsupported）。Go core 不提供 turn cancellation 和 compaction，rubric 明确要求 Go 方案自己补上，方案没有补，而是放弃了需求。
- 模型切换只存了 setting，没有 `WithModelResolver`，fast/careful 实际是同一个模型，业务需求没有满足。
- rubric 没覆盖的问题：生产代码依赖 `agentstest` 测试替身当模型；长期保留在 per-Flow 状态上限下会让 session 失败结束，方案在 README 承认但没处理；`start` 的 RequestID 固定，加上 `IDReuseDisallow`，同一员工的 Flow 关闭后无法重开。
- 好的地方：工具结果把 `call.IdempotencyKey` 当作预订 reference；写工具用 `ToolEffectNonIdempotentWrite`，审批默认开启；Flow ID 来自员工。
- 避免失败的 skill 指引：dex-sdk `patterns.md#durable-ai-agents` 和 `#sequentially-chunked-attributemap`。当所选库（Go core）缺少 Stop 或 compaction 时，应改写手写 Flow：用分块 AttributeMap 存历史、为显式范围写摘要、Stop RPC 只取消无副作用的 Step 再加一个收尾 Step；或按 rubric 自己补上缺的能力，而不是把需求标为 unsupported。模型切换应按 builtin loop 文档用 `WithModelResolver` 读 session settings。

rubric_passed/rubric_total: 6/10
