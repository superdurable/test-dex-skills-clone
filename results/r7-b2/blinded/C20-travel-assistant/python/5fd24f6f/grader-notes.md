# C20 travel assistant / 5fd24f6f 评分说明

- 整体质量高：手写 Flow，turn-state 单锁串行化所有状态提交，慢操作（模型、摘要、工具、订票）不持锁、结果交给短的 Commit/Record Step；Stop、审批、回合循环的竞态处理完整，`write_in_flight` 明确划定"已开始的订票"边界。
- 最严重的 Dex 规则偏差（未导致失分）：审批用单个 `approval-decisions` Channel，而 skill 要求 ChannelMap 按 tool-call ID 分键；方案靠 RPC 与 `AwaitApproval` 两处校验 `approval_id` 达到同等保证，过期或重复决定会被消费并忽略。
- 次要问题：`_next_after_tool` 等辅助函数里做 `go_to`，导致 `dexcli visualize` 报 5 个 `unreachable_step`，FDG 图不完整；`turn-state` 未声明 `writes_require_lock`（`lock_requirement_not_declared`）；`history-meta` 与 `history-chunks["current"]` 本身不加锁，只靠所有写入方都持 TURN 锁来保证互斥。
- reload 快照不是 skill 推荐的单个只读 snapshot RPC，而是 `get_attributes` + `get_queued_messages` RPC + 分页读三次调用，不是同一时刻的一致视图；rubric 允许 Attribute 读取，因此不扣分。
- `ExecuteWrite` 对计费写操作重试 4 次；skill 默认非幂等写只试一次，但这里每次复用同一个调用方 reference，订票服务按 reference 幂等，符合 rubric 允许的"复用 reference 的重试"。
- rubric 未覆盖：消息按 `message_id` 去重（好）；`recent-messages` 窗口与分块历史双写（合理）；多年的 Flow 历史持续增长，方案未做 continue-as-new，只在 DESIGN.md 中提示需核对 Server 每个 run 的历史上限；回合结束状态是 `idle` 加一条 system 消息，没有显式的 `stopped` 状态值。
- 改进建议：按 patterns.md「Approvals and questions」改用以 call ID 为键的 ChannelMap；按「Long waits and the browser」提供一个加载 Channel 和当前块的只读 snapshot RPC；把 `go_to` 内联到各 Step 的 execute 中，让 FDG 分析器能看到全部边。

rubric_passed/rubric_total: 10/10
