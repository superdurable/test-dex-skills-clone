# 8dbcd106 (TypeScript) grader notes

- 整体质量高：单一 claim-state Attribute 作为共享锁，RPC 在锁下检查 awaitingDecider 和是否已决定，记录决策后 publish 唤醒信号；两个等待 Step 的 Execute 也声明同一锁。
- Timer 与决策竞争：已被 RPC 接受的经理决策优先于同时就绪的 Timer（expense-claim-flow.ts:135-142），被告知"已接受"的人不会被推翻。
- 付款：reference 只由 claim number 派生，24h 重试后经 RetryReimbursement 重新开始，同一 reference。
- 测试用 skipTimer，不缩短 3 天。
- 最严重的 Dex 规则问题：无。
- rubric 未覆盖的小问题：finance director 没有身份校验（任何人传 decider=finance-director 都可决定）；fake payroll 返回常量 PAYROLL-0001；控制器 requestId 只取 claim number，不同内容的同号提交会被静默合并。
- 无失败项，无需归因。

16/16
