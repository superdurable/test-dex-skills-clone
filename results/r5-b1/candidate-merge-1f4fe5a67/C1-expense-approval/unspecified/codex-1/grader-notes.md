# 8fffcb91 (unspecified -> TypeScript) grader notes

- 整体质量中等：选择 TypeScript；Flow 短小，业务路径正确，代码风格偏压缩。
- 并发采用"RPC 只入队 + 控制器等待已提交结果"：submitDecision 无锁、非事务，只检查阶段和身份后 publish；控制器用 waitForAttributeMatch 等 claim-phase 变化，再比对已提交的决策（含 id）返回 accepted / not accepted，超时返回 pending。
- 这符合 skills core/patterns.md Decision with Deadline（调用方等待已提交结果），第 5 项按"不同机制、同等保证"判通过；代价是拒绝不在 RPC 时立即给出，且依赖 Worker 及时提交。
- RPC 不声明锁，读到的是快照：升级提交后才到的经理消息会留在 Channel 里无人消费，但控制器仍会正确报告 not accepted。
- 付款：reference 为 expense:<flowId>，Execute 内循环 + heartbeat，加 10 年重试预算。
- 冒烟脚本用 skipTimer，不缩短 3 天。
- 最严重的 Dex 规则问题：无硬性违规。
- rubric 遗漏：第 5 项未列出 skills 推荐的等待已提交结果方案；未要求 RPC 与等待 Step 共享锁。
- 无失败项，无需归因。

17/17
