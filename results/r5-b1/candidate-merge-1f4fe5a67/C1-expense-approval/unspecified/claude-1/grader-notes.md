# 2d4d38fe (unspecified -> TypeScript) grader notes

- 整体质量高：选择 TypeScript；单一 claim-record Attribute 作为共享锁，RPC 在锁下检查阶段后直接写入 approved/rejected 并 publish，和参考设计同构。
- Timer 与决策竞争：AwaitManagerDecision 以已提交的 stage 为准，锁下决策先于升级提交时仍然计数（expense-claim-flow.ts:131-142）。
- 付款：短重试（10 分钟）后进入 RecordPaymentDelayed，再用 1 小时 durable Timer 循环重试，同一 reference，并在状态中显示 paymentDelayed，设计清晰。
- 控制器校验身份（员工提交、finance director 身份），错误给出可读信息；读状态用 getAttributes。
- 测试用 skipTimer，不缩短 3 天。
- 最严重的 Dex 规则问题：无。
- rubric 未覆盖的好点：paymentDelayed 让用户看到付款延迟；拒绝原因细分。
- 无失败项，无需归因。

17/17
