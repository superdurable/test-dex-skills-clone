# d95aa700 / C20-travel-assistant 评分说明

- 整体质量较高：手写 `TravelConversation` Flow，Stop 与所有 turn-state 写入者共用 `Conversation` lock，并用 turn ID 去重 `FinishTurn`，没有发现竞态；卡片操作 SYNC、重试复用 reference、`ReconcileCardRequest` 用 `AttemptProgress` 区分未开始和结果未知，处理得当。
- 最严重的 Dex 规则问题：卡片请求 ID 和 booking reference 都是 `requestKey(FlowID, turnID)`（state.go:217），是每个 turn 一个，不是每个 call 一个。Flow 允许同一 turn 内 `RecordToolResult -> GenerateAnswer` 再提出卡片请求，这时第二个请求和第一个共用 ID：迟到的 approve 会放行员工没看到的请求，`ApplyCardRequest` 按 reference 查到第一笔 receipt，新操作不会执行，却被报告成旧结果。第 4、5 项因此 fail。
- 第 8 项 fail：Stream 和提交消息都正确，但 `GetSnapshot` 只返回 `inbox.Size`，reload 后排队消息的文本看不到（SDK 有 `PendingMessages`，没有用）。
- 第 2 项判 pass，但有隐患：旧页由 `ArchiveHistory` 拷到 Worker 本地 bbolt 文件后从 Dex 删除，历史的持久性依赖单个 Worker 的磁盘；`GetHistoryPage` 在 RPC 里读本地库（不持有 lock，允许）；刚关闭的页可能在 summary 覆盖前就被删除（model input 来自 `ModelMemory`，这里无害）；`ArchiveHistory` 没有 failure route，归档卡住会堵住 inbox。
- rubric 没覆盖的：summary 只是规则拼出的摘录（compaction 策略不计分）；visualize 的 `lock_requirement_not_declared` 警告实际已被所有写入者共用 lock 规避；示例用的外部 bbolt 超出了"返回固定结果的函数"的要求。
- 能避免失败的 skill 指引：patterns.md "Durable AI agents / Tools"中的"Give every call a stable ID"和"Pass the stable call ID to integrations"（第 4、5 项）；"Approvals and questions"中的"ChannelMap keyed by tool-call ID"；"Queued and steered messages"中的"leave queued messages pending so the user can inspect"（第 8 项）。

7/10
