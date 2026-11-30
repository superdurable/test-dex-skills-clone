# 049316cc / C20-travel-assistant 评分笔记

- 整体质量高。Go 手写 Flow `TravelConversation`，靠单个 `conversation` Attribute 加 Phase 状态机管理回合。每个回合结束后按 sequence 归档到 bbolt 外部存储，分页读取有界。答案通过 Dex Stream 实时输出，完成的消息提交到 Attribute。
- 卡片操作的设计很扎实。审批绑定 `RequestID`，reference 由 flowID/runID/turn/call 的 digest 生成，稳定且跨员工唯一。`ApplyApprovedRequest.WaitFor` 在锁内提交 `effectRunning` 作为“已开始”边界，Stop 与它串行化：边界之前的调用可以撤回，边界之后的调用一定结算并保留结果。日志显示 timeout_after_apply 之后用同一 reference 重试，得到 duplicate，没有重复扣款。
- 没有严重的 Dex 规则违规。次要问题有两个。一是 `conversation` 没有声明 `WritesRequireLock`（visualize 报 `lock_requirement_not_declared`），但目前所有写入方都显式加了锁。二是队列（最多 128 条，每条 8 KiB，约 1 MB）、当前回合和 Recent 都放在同一个 Attribute 里，体积偏大，每次 RPC 都要整体读写。
- 摘要没有显式记录覆盖范围（没有 `summarizedThrough` 一类的字段），边界由 Recent 和 Summary 在 `AdvanceConversation` 中原子更新来隐式保证。我按“同等保证的替代机制”判了通过。更严格的评审者可能判第 2 项不通过。
- rubric 没覆盖到的地方：归档是 Worker 本地 bbolt 文件，README 写明一个文件只能配一个 Worker，不支持多 Worker 水平扩展。approval 用锁内 RPC 加 Phase，不用 keyed ChannelMap，效果等价。Stream 每次写入的是累积全文而不是增量，带宽偏大但实现简单。卡片调用失败后用每分钟一次的 Timer 无限重试，没有设 outcome_unknown 的终止状态。
- 可借鉴的 skill 指引：若遵循 `patterns.md#sequentially-chunked-attributemap`，历史可以留在 Dex 内，同时显式记录摘要范围。若遵循定义上 `WritesRequireLock` 的建议，可以消除 lint 警告。

rubric_passed/rubric_total: 10/10
