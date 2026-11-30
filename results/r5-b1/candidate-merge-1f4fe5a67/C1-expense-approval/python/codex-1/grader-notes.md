# d6bdb94d (Python) grader notes

- 整体质量中等：单文件 Flow 简洁，业务路径正确，但控制器是每次调用都启动一个 Worker 的 CLI，较重。
- 并发采用"RPC 只入队 + 控制器等待已提交结果"：RPC 在 STATE 锁下检查角色和阶段后 publish 并返回 queued，没有记录"已决定"；控制器 wait_for_step_completion 后比对已提交的 Decision（含 decision_id）返回 accepted / not_accepted。
- 这符合 skills core/patterns.md Decision with Deadline（调用方等待已提交结果），第 5 项按"不同机制、同等保证"判通过；代价是拒绝依赖 Worker 在 30 秒内提交，超时只抛异常。
- 读状态用无锁的 get_claim RPC（快照模式，可读已关闭的 run），rubric 允许只读 RPC。
- 付款：Execute 内 time.sleep 循环 + heartbeat，加 365 天重试；Flow ID 直接用 claim number，reference 为 expense-claim:<claim>。
- 最严重的 Dex 规则问题：无硬性违规。
- rubric 遗漏：第 5 项未列出 skills 推荐的等待已提交结果方案；未检查控制器默认 request_id 只取 claim number（不同内容的同号提交会被静默合并）。
- 无失败项，无需归因。

16/16
