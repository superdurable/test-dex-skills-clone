# a175b827 / C20-travel-assistant 评分笔记

- 整体质量高：手写 Go Flow，分块 AttributeMap + 外部 HistoryArchive 分页历史，摘要带 `CoveredThrough` 范围，单一 `attrMeta` 锁串行化所有写 turn 的 Step 和 RPC，Stop 只取消 `CallModel`/`AwaitApproval`，订票/退票有独立 Step、稳定引用 `hash(FlowID/callID)`、重试耗尽记 unknown-outcome。编译和 visualize 都通过。
- 最严重的 Dex 规则问题：`SendMessage` RPC 直接把用户消息写进历史和 `recent-messages`（`travel/flow.go:967`），违反 "Why not write the transcript from the RPC"（`dex-app-builder/references/core/patterns.md:566`、`:1107`：排队消息应留在 Channel 里，FIFO 由等待 Step 消费）。
- 由此产生真实 bug：工作中发来的消息 seq 夹在当前回答中间；下一轮 `modelContext`（`travel/state.go:166`，`Seq <= turnSeq || TurnSeq == turnSeq`）会漏掉上一轮在该消息之后写入的 tool result 和最终回答，模型收到"有 tool call 无 result"的输入。分页历史的顺序也被打乱。另外 RPC 需要锁 `attrMeta`，回答进行中发消息会频繁锁冲突，靠 controller 重试 12 次兜底。
- 其他小问题（rubric 未扣分）：Stop 不取消 `RunReadTool`，读工具运行时 Stop 要等它结束才收尾；审批用单一 Channel 而非按 callID 的 ChannelMap，靠 `PendingApproval.CallID + ArgsHash` 绑定，保证等价；visualize 报 5 个 `lock_requirement_not_declared`（Attribute 未声明 `WritesRequireLock`）。
- rubric 未覆盖的优点：审批绑定参数 hash，防止参数变化后误批；`CommitSummary` 用 `BaseCovered` 做乐观校验，后台摘要与下一轮并行安全；归档前先幂等 `PutChunk` 再删 Flow 内 chunk。
- rubric 未覆盖的缺点：历史 chunk 迁出 Flow 后依赖外部存储的持久性（fake 是内存实现）；快照只返回排队数量，排队消息文本靠历史页获取。
- 若遵循 patterns.md "Durable AI agents" 中"排队消息留在 Channel、由 input wait Step FIFO 消费并写入 transcript"的指引，第 6 项可通过，也不会出现上下文缺失 bug。

9/10
