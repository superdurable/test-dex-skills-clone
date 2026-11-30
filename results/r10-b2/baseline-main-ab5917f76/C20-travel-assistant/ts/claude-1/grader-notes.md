# d176f807 / C20-travel-assistant 评分笔记

- 总体质量高：手写一个员工一个长期 Flow；消息存在按 100 条分 chunk 的 AttributeMap 里，从不删除；model-context 只放 summary（带 summarizedThroughSeq）加最近的消息；Stop 和所有写 turnState 的 Step 共用 turn-state lock；写操作用 `<flowId>/<callId>` 作 reference，并有 RecoverWriteTool 记录 unknown。
- 最严重的 Dex 规则问题：审批值校验不严。AwaitApproval（travel-flow.ts:243）用 `!decision.approved` 判断，jsonCodec 不做运行时类型校验，http.ts:25 原样透传 body，所以 `"false"`、`1` 这类 truthy 值也会批准扣卡操作。callId 和 requestHash 的绑定是对的，但不满足「只有明确的批准值才算批准」，第 4 项判 fail。
- visualize 报了 6 个 `locked_method_external_call` warning，都是误报：appendMessage、chunkToken、isWriteTool 都是本地纯函数，持锁的 Execute 里没有外部调用；controller 也对 RpcLockConflictError 做了重试。
- rubric 没覆盖的问题：第 100 条消息归档后 CURRENT 被删掉，这时 reload 的 snapshot 只有空页加 olderToken，最近的历史要再翻一页才能看到（体验缺口，不影响第 8 项）。
- rubric 没覆盖的问题：CallModel 重试 3 次会把重复文本写进 Stream，没有 turn marker（属于 not scored）；RecoverWriteTool 依赖题目没承诺过的 lookupReference 接口，查询失败时会记录 unknown，可以接受。
- 做得好、rubric 没要求的地方：审批绑定了请求的 SHA-256 hash，执行的是冻结后的请求，不是模型输出；decided 标记防止重复决策；Stop 带 turnId，避免误停新的回答。
- 怎样避免这项失败：在 AwaitApproval 或 decideApproval 里只把字面量 `true`（或明确的 approve 枚举值）当作批准，其他值一律当作拒绝或报错。skills 里没有直接写这条规则；patterns.md 的 durable-ai-agents 审批部分可以补一句「JSON codec 不校验类型，只有明确的批准值才放行」。

9/10
