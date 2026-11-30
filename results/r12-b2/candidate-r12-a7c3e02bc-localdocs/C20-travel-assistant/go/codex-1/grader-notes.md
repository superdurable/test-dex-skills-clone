# C20 / 64c8755a 评分笔记

- 总体质量高：手写 Go Flow，编译和 visualize 都通过。Stop 的状态机（Answering/Awaiting/Decided/Paying/StoppingPayment）很完整，所有写 turn 状态的 Step 和 Stop RPC 共用 `conversation` 锁。卡操作在独立 Step 中运行，重试时复用 FlowID 作用域的 reference，并有 reconcile 和 unconfirmed 结果。审批绑定 call ID。
- 最严重的问题（第 8 项失败）：重新加载用的快照 `GetStatus` 对排队消息只返回 `inbox.Size(ctx)` 计数（`travel/conversation_flow.go:146`），没有返回消息文本。员工已经发出、还在排队的消息在 reload 后看不到。应该用 Channel 的 pending messages 读取。
- 历史分页没有用 skill 推荐的 sequentially chunked AttributeMap，而是每 32 条启动一个顶层 `TranscriptPageFlow`。这类 Flow 在 DeadEnd 后保持 RUNNING，不受 closed-run retention 清理，所以数据不会丢，判为等价机制通过。代价是每个员工会有上千个永不关闭的 Flow，并且要从 Step 里跨 Flow 写入。这违背了 `core/flow.md` 划分 Flow 边界的决策表：分页数据和对话属于同一个 owner、同一个生命周期，应该放在原 Flow 的 AttributeMap 里。
- `contextSummary` 是确定性折叠出的摘要（计数和最近主题），覆盖范围显式（`Through`）。压缩策略不计分。
- visualize 报了 3 个 `lock_requirement_not_declared` 警告。实际所有写入都持有同一把锁，`ArchiveTranscript` 只在两个 turn 之间运行，所以没有竞争。但按 skill 应该声明 `dex.WritesRequireAttributeLock`，让分析器能证明这一点。
- 卡操作最多重试 4 次（复用 reference），rubric 允许。skill 的默认做法是"非幂等写只尝试一次"。
- rubric 没覆盖到的好处：审批和决定都写入 transcript；Stream 帧带 generation/attempt/offset，可以区分重试；controller 对 RPC 锁冲突会重试。
- rubric 没覆盖到的风险：Client 通过闭包在构造之后注入（`client func() *dex.Client`）。
- 如果遵循 skill `core/patterns.md#durable-ai-agents`（"The UI recovers from durable state"）和 Channel 读取 pending messages 的做法，第 8 项可以避免失败；如果遵循 `#sequentially-chunked-attributemap`，可以避免多余的归档 Flow。

rubric_passed/rubric_total: 9/10
