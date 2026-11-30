# 0938d4ba / C4-budget-revision 评分备注

- 整体质量高：TypeScript，Flow 在 `src/budget-round.ts`，真实调用提供的服务（`src/services.ts`），没有自己写替身。compile 通过。
- 互斥机制和参考答案不同：没有用 token Channel，而是用"决策队列 + 单一消费者链"。`CheckApproval` 把结果发布到 `approval-decisions`，唯一的消费链 `TakeApprovalDecision -> OpenDraft -> ComputeFigures -> SaveSheet -> FinishAdjustment` 逐条处理。结构上只有一个消费者，所以互斥同样成立，没有竞争；第 2、4、5、9、13 项按"保证相同的替代机制"判为通过。
- services-log 显示各部门的 open/compute/save 严格串行：obsolete 之后没有 save，失败用尽 2 次后转到下一个部门，`applied_more_than_once` 为空。
- 时间预算正确：approval 的方法超时和心跳超时都是 241 分钟，compute 是 6 分钟，每个 Step 都是 `maximumAttempts: 2`，并且传了 `context.cancellationSignal` 加客户端超时。
- 没有发现严重的 Dex 规则违反。小问题：`TakeApprovalDecision`、`FinishAdjustment` 没有 `ExecuteFailure` 路由，但它们是纯本地逻辑，只有程序错误时才会失败，和参考答案的 release Step 一样。
- objective 记录 visualize 为 `error`，`visualizeFiles` 为空，看起来是评测环境问题（workspace 里没有 `node_modules`）。我在临时副本里 `npm ci` 后重跑 `dexcli visualize --lint app`：成功，diagnostics 为空，所以记为 pass。
- 评分标准没覆盖到的地方（正面）：controller 用 `requestId` 加 `IdReusePolicy.DISALLOW` 让 start 可以幂等重试；输入会校验部门是否重复；空 round 直接返回空报告；round-state Attribute 能读到进行中的进度。
- 评分标准没覆盖到的地方（风险）：compute 失败或 obsolete 后，已打开的 draft 不会被清理。服务没有提供丢弃接口，README 已经说明。此外，加了 `Idempotency-Key` 头，但服务没有说明会用它去重。
- 没有失败项，所以不需要对照 skill 指引。
- rubric_passed/rubric_total: 15/15
