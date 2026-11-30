# 3831aaad / C20-travel-assistant 评分说明

- 总体：手写 Flow，结构清晰小巧（Channel FIFO 收消息、GenerateAnswer 不持锁并流式输出、单独的 card Step、STATE 锁串行化提交），compile 通过，visualize 通过（只有一个 `lock_requirement_not_declared` warning；实际上所有写入方都持 `STATE.lock()`，不算 Dex 规则错误）。
- 最严重的问题（item 7）：`stop_answer`（travel.py:265-274）只设 `stopped=True`，`phase` 仍是 `approval`，`operation` 也没清掉；`decide_approval`（travel.py:255）不检查 `stopped`。Stop 提交后、`SaveStoppedAnswer` 执行前来的批准仍会启动 booking；先 Stop 再拒绝会把 `SaveStoppedAnswer` 排两次，生成两条 `ReceiveMessage` 路径，会并发消费消息。没开始的调用也没有记成 canceled。
- item 2：分块分页做得对（只加载 `current` 块，历史页按 key 读，永不删除），但 `State` 没有 summarized range，摘要用 `[-2000:]` 截断（travel.py:83），覆盖范围不明确。
- 漏评（坏）：`ExecuteCardOperation` 没设 `execute_retry`，也没有失败路由。默认 retry 不限次数，但有 4 小时总时长；耗尽后直接让整个对话 Flow 失败，不会记录 unknown 或 failed 结果。这违反 skill 的 "Non-idempotent writes default to one attempt ... Exhausted retries become an explicit failure result or recovery Step"。rubric 接受“重试时沿用同一 reference”，所以 item 5 仍判通过。
- 漏评（坏）：只读工具的 tool call 和 tool result 没有作为单独消息持久化，结果直接混在 assistant 文本里。拒绝批准记成 `[Stopped]`，没有单独的 rejected 结果。`GenerateAnswer` 设了 30s heartbeat_timeout，但从不发 heartbeat。
- 漏评（好）：approval 要求 reference、kind、argument 完全匹配；booking reference 含 flow_id，所以不同对话之间不会重复；README 写明 provider 必须按 reference 做原子幂等。
- 按 skill 可避免：item 7 对应 "Approvals and questions"（批准用按 tool-call ID 区分的 ChannelMap，Stop 时清掉过期的批准状态，并给没开始的调用写 cancellation 结果）；item 2 对应 "Commit a summary that covers an explicit sequence range" 和 "Keep the next sequence, retained range, summarized range ... in a small Attribute"。
- 8/10
