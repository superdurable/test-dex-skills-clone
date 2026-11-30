# 30b8ad46 / C20-travel-assistant 评分笔记

- 总体质量高：手写 Go Flow（`travel/flow.go`），编译通过，visualize 通过（3 个 warning）。分块 AttributeMap 历史、summary + `SummarizedThrough` 范围、Turn 状态锁、Stop 用 canceling steps、写操作一步一 Step 且 reference = hash(FlowID/callID)、outcome unknown 恢复 Step、Stream + 快照 RPC 都齐全。
- 最严重的 Dex 规则偏差：审批用单个 `Approvals` Channel，而不是 skill 要求的按 tool-call ID 键控的 ChannelMap；靠 `DecideApproval` 校验 CallID + ArgsHash 以及 `requestApproval` 丢弃不匹配的旧决定来补救，保证等价，所以第 4 项仍通过。
- 次要问题：`turn` Attribute 未声明 `dex.WritesRequireLock()`（visualize warning `lock_requirement_not_declared`），实际所有写入方都用同一把 `turnLock`，无竞态；`compactContext` 无锁写 `model-context`，目前因执行顺序和 Stop 取消而安全，但较脆弱。
- `performWriteTool` 重试 5 次（复用同一 reference，服务按 reference 幂等），偏离 skill "非幂等写默认一次尝试"，但符合 rubric "重试复用 reference"。
- rubric 未覆盖的点（好）：审批绑定 ArgsHash，防止用户批准的内容与实际执行不一致；`context.WithoutCancel` 保证已开始的预订不被取消信号打断；`ExecuteDurability: Sync`。
- rubric 未覆盖的点（坏）：Stop 时已流出的部分回答不落库且历史里没有 "stopped" 标记（只有 Turn 中残留的 `StopRequested=true` 和 Stream 的 `turn_ended` 事件）；被拒绝的调用若在 `recordToolResult` 前按 Stop，结果文字写成 "canceled before it ran" 而非 "declined"；callModel 重试会重复写 Stream delta（有 `answer_start` 标记缓解）；compaction 只在 turn 开始时触发，turn 内 tool 轮次让 Recent 增长（有 MaxRounds 上限）。
- 快照的 `Latest` 只是 current chunk，刚滚动归档后可能几乎为空，需靠 OlderToken 翻页。
- 若遵循 skill "Use a ChannelMap keyed by tool-call ID for approvals" 与 "Non-idempotent writes default to one attempt"，可消除上述两处偏差；遵循 "The resolution Step ... marks the turn stopped" 可让历史中有显式停止标记。
- rubric_passed/rubric_total: 10/10
