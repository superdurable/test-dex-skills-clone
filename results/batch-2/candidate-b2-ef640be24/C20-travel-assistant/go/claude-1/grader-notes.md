# 9a7cc2a2 (Go, hand-written Flow)

- 整体质量高：模型调用与提交拆分（`CallModel` 不持锁，`CommitModelOutput` 持 `TurnAttr`+`HistoryMetaAttr` 锁），Stop RPC 与所有写 turn 的 Step 共用 `TurnAttr` 锁，`Turn.Effect` 标记让已开始的订票不被取消。
- 审批用 ChannelMap 按 call ID 分队列，外加请求 digest 校验，绑定严格。
- 卡操作 Step 单独、5 次重试复用 `flowID/callID` 引用，耗尽后记录 unknown，不换引用重发。
- 历史：50 条/chunk 的顺序分块 AttributeMap，分页只加载一个 chunk，摘要覆盖显式区间 `SummaryThrough`，从不删除。
- 无严重 Dex 规则违规。小问题（rubric 未覆盖）：`CompactHistory` 把已摘要过的消息也再次交给 summarizer；`visualize` 有 `unreachable_step` 警告（ResolveStoppedTurn 只从 RPC 到达，与参考一致）。
- rubric 未覆盖的加分点：DecideApproval 的 digest 校验、SendMessage/Stop 的 request ID 幂等。
- 无失败项。

10/10
