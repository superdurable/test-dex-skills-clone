# C20 8761446b 评分笔记

- 总体质量较高：手写 Go Flow，编译和 visualize 都通过。turn 状态机清晰：AwaitMessage 复制模型选择，GenerateReply 不持锁、流式写 Stream，RecordReply 在锁下持久化 tool call。支付分成两步，DispatchApproval 在锁下做决定，RunPayment 不持锁调用外部服务，引用稳定，还能恢复超时。Stop 共用 Conversation 锁，只取消无副作用的 Step，已开始的支付会走完（settling）。
- 最严重的 Dex 规则问题（item 2 不通过）：已封存的 history 页搬出 Dex，写进 Worker 本地的 bbolt 文件（`ArchiveHistory` -> `services.archivePage`），`GetHistoryPage` 这个 RPC 再从本地文件读。这违反 "Dex is the default store" 和 "Bound growing collections: sequentially chunked AttributeMap"，也没有确认的需求。history 的持久性绑在单个 Worker 的磁盘上，多 Worker 时读不到，Dex 的备份恢复也带不上它（README 自己也要求一个 Worker 对一个数据库）。
- 潜在 bug：`conversation.append` 在 Tail 满 32 条时直接覆盖 `s.Sealed`，只在 turn 结束后归档。如果真实模型在一个 turn 里连续调用工具，追加超过 32 条，上一页就丢了。mock 模型每个 answer 最多调用一次工具，所以没暴露。
- 次要：`Conversation` 单个 Attribute 每次改动都整体重写，里面有 Tail、Sealed、Recent 三份 entry 列表，总量有上界，但 visualize 报了 `lock_requirement_not_declared`。summary 是确定性拼接的笔记，不是模型生成的摘要（rubric 不评压缩策略）。
- rubric 漏掉的点：好的方面，送消息用 RequestID 去重，approval ID 绑定 turn 和具体内容，cancel 账本保证一个 booking 最多 credit 一次，这些都没计分。坏的方面，没有一条 item 要求 RPC 不做外部 I/O，也没考核 Worker 本地状态带来的部署约束。
- 按 skill 怎么避免：照 dex-app-builder SKILL.md 的 "Dex is the default store" 和 patterns.md#sequentially-chunked-attributemap 做，把每页放进 AttributeMap chunk，按已知 key 精确加载，就同时解决了外部存储和 Sealed 覆盖这两个问题。
- 9/10
